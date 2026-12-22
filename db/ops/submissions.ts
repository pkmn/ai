import {DatabaseSync} from 'node:sqlite';

import {formatUtcDateTime, validateVersion} from '../../static/util';
import {ensureAgentLadderStats} from '../agent-ladder-stats';
import * as teams from '../agent-ladder-teams';
import {getAgentLadders} from '../agent-ladders';
import {
  ActivateStagedVersionInput,
  AgentVersionRow,
  ApplySubmissionStatusInput,
  ApplySubmissionStatusResult,
  CreateSubmissionInput,
  DiscardStagedVersionInput,
  MAX_RETAINED_FAILED_VERSIONS,
  SmokeStatus,
  WipeVersionResult,
  computeAgentTournamentStatuses,
  evaluateLadderEligibility,
  getPerLadderBlockReason,
  getVersionById,
  getVersionBySlugAndLabel,
  isVersionClaimed,
  loadPerLadderBlocks,
} from '../agent-versions';
import {getAgentById} from '../agents';
import {hasBadSmogonStanding} from '../developers';
import * as eligibilityNotifications from '../eligibility-notifications';
import * as entries from '../ladder-entries';
import * as entryEvents from '../ladder-entry-events';
import {getLadder, resetLadderAgentWeightEpoch} from '../ladders';
import {snapshotBucketAt} from '../rating-snapshots';
import * as smokeDiagnostics from '../smoke-diagnostics';
import {upsertTournamentEntrant} from '../tournament-entrants';
import {getTournament, getTournamentClosesAt} from '../tournaments';

import * as ratingOps from './ratings';
import {httpError} from './sqlite';
import type {TransactionRunner} from './tx';

export function createSubmission(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: CreateSubmissionInput
): AgentVersionRow {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tournamentIds = input.tournamentIds ?? [];
  let version: string;
  try {
    version = validateVersion(input.version);
  } catch (err: any) {
    throw httpError(400, err.message);
  }
  return inTransaction(() => {
    // Only 'disabled' projects are blocked at the top level; 'pending' projects are intentionally
    // permitted to submit tournament-only OCI entries while gated from ladders below.
    const agent = getAgentById(db, input.agentId);
    if (!agent || agent.status === 'disabled') {
      throw httpError(403, 'Project is disabled.');
    }
    if (hasBadSmogonStanding(db, input.agentId)) {
      throw httpError(403, 'Smogon account for this project is not in good standing.');
    }
    if (!input.ladderIds.length && !tournamentIds.length) {
      throw httpError(400, 'Select at least one active ladder or open tournament.');
    }

    if (isVersionClaimed(db, input.agentId, version)) {
      throw httpError(409, `Version "${version}" already exists for this project.`);
    }

    if (input.ladderIds.length > 0 && tournamentIds.length > 0) {
      throw httpError(
        400,
        'Ladder (arm64) and tournament (linux/amd64) submissions validate on separate ' +
          'hosts; submit them as separate versions.'
      );
    }

    if (input.ladderIds.length > 0) {
      const {summary: status, ladders: ladderStatuses} = evaluateLadderEligibility(
        db,
        input.agentId,
        now
      );
      if (!status.canSubmit) {
        const code = status.label === 'Pending' || status.label === 'Qualified' ? 403 : 429;
        throw httpError(
          code,
          status.reason ?? 'Project is not currently eligible to submit to ladders.'
        );
      }
      const qualifiedSlots = new Set(getAgentLadders(db, input.agentId));
      const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
      for (const ladderId of input.ladderIds) {
        const ladder = getLadder(db, ladderId);
        if (!ladder) {
          throw httpError(400, `Unknown ladder "${ladderId}".`);
        }
        if (ladder.status !== 'upcoming' && ladder.status !== 'active') {
          throw httpError(
            400,
            `Ladder "${ladderId}" is ${ladder.status} and closed to submissions.`
          );
        }
        if (!qualifiedSlots.has(ladder.slot)) {
          throw httpError(
            403,
            `${agent.name} is not qualified for the ${ladder.name} ladder.`
          );
        }
        const ladderStatus = ladderStatusById.get(ladderId);
        if (!ladderStatus?.canSubmit) {
          throw httpError(
            429,
            ladderStatus?.reason ??
                `Project is not currently eligible to submit to ${ladder.name}.`
          );
        }
      }
    }

    if (tournamentIds.length > 0) {
      if (input.package !== 'oci') {
        throw httpError(400, 'Tournament submissions only support OCI container images.');
      }
      const tourneyStatuses = new Map(
        computeAgentTournamentStatuses(db, input.agentId, now).map(s => [s.tournamentId, s])
      );
      for (const tid of tournamentIds) {
        const ts = tourneyStatuses.get(tid);
        if (!ts) {
          throw httpError(400, `Tournament "${tid}" is not open for submissions.`);
        }
        if (!ts.canSubmit) {
          const code = now >= ts.closesAt ? 400 : ts.nextEligibleAt !== undefined ? 429 : 409;
          throw httpError(code, ts.reason ?? `Already entered in ${ts.name}.`);
        }
      }
    }

    const res = db.prepare(`
      INSERT INTO agent_versions (
        agent_id, developer_id, version, package, url,
        sha256, auth_token_encoding, ladders_json, tournaments_json, smoke_status, submitted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      input.agentId,
      input.developerId ?? null,
      version,
      input.package,
      input.url,
      input.sha256,
      input.authTokenEncoding ?? null,
      JSON.stringify(input.ladderIds),
      JSON.stringify(tournamentIds),
      now
    );
    const versionId = Number(res.lastInsertRowid);

    if (input.ladderIds.length > 0) {
      eligibilityNotifications.markCurrentLaddersNotified(db, input.agentId, input.ladderIds, now);
    }

    if (input.teamsByLadder) {
      teams.replacePendingTeams(db, input.agentId, input.teamsByLadder, now);
    }

    return getVersionById(db, versionId)!;
  });
}

function retireExcessNonAnchorEntries(
  db: DatabaseSync,
  opts: {
    ladderId: string;
    ladderName: string;
    agentId: number;
    excludeVersionId: number;
    retireVersionId?: number;
    now: number;
  }
): number | undefined {
  return entries.trimExcessNonAnchorEntries(db, {...opts, maxActive: 1});
}

function enrollVersionInTournamentIfOpen(
  db: DatabaseSync,
  tournamentId: string,
  agentId: number,
  versionId: number,
  enforceCloseAt?: number
) {
  const tournament = getTournament(db, tournamentId);
  if (tournament?.status !== 'scheduled') return;
  if (
    enforceCloseAt !== undefined &&
    enforceCloseAt >= getTournamentClosesAt(tournament.startsAt)
  ) {
    return;
  }
  const alreadyEntered = db.prepare(
    'SELECT 1 FROM tournament_entrants WHERE tournament_id = ? AND agent_id = ?'
  ).get(tournamentId, agentId);
  if (alreadyEntered) return;
  const countRow = db.prepare(
    'SELECT COUNT(*) AS count, COALESCE(MAX(seed), 0) AS max_seed ' +
    'FROM tournament_entrants WHERE tournament_id = ?'
  ).get(tournamentId) as {count: number; max_seed: number};
  if (tournament.maxEntrants !== undefined && countRow.count >= tournament.maxEntrants) return;
  upsertTournamentEntrant(db, {
    tournamentId,
    agentId,
    versionId,
    seed: countRow.max_seed + 1,
  });
}

function enrollActivatedVersion(
  db: DatabaseSync,
  version: AgentVersionRow,
  ladderIds: readonly string[],
  tournamentIds: readonly string[],
  telemetry: {initMillis: number; turnMillis: number; peakRam: number},
  now: number,
  retireByLadder?: Record<string, number>
): Record<string, number> {
  const targetLadderSet = new Set(ladderIds);
  if (retireByLadder) {
    for (const lid of Object.keys(retireByLadder)) {
      if (!targetLadderSet.has(lid)) {
        throw httpError(
          400,
          `Cannot specify a replacement target for untargeted ladder "${lid}".`
        );
      }
    }
  }
  const retiredByLadder: Record<string, number> = {};
  const upsertEntry = db.prepare(`
    INSERT INTO ladder_entries (
      ladder_id, version_id, role,
      mean_init_millis, mean_turn_millis, mean_ram, peak_ram,
      started_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id, version_id) DO UPDATE SET
      role = excluded.role,
      retired_at = NULL,
      mean_init_millis = CASE
        WHEN ladder_entries.matches = 0 THEN excluded.mean_init_millis
        ELSE ladder_entries.mean_init_millis
      END,
      mean_turn_millis = CASE
        WHEN ladder_entries.matches = 0 THEN excluded.mean_turn_millis
        ELSE ladder_entries.mean_turn_millis
      END,
      mean_ram = CASE
        WHEN ladder_entries.matches = 0 THEN excluded.mean_ram
        ELSE ladder_entries.mean_ram
      END,
      peak_ram = MAX(ladder_entries.peak_ram, excluded.peak_ram)
  `);

  for (const ladderId of ladderIds) {
    const ladder = getLadder(db, ladderId);
    if (!ladder) continue;
    teams.promotePendingTeams(db, ladderId, version.agentId);

    const retiredId = retireExcessNonAnchorEntries(db, {
      ladderId,
      ladderName: ladder.name,
      agentId: version.agentId,
      excludeVersionId: version.id,
      retireVersionId: retireByLadder?.[ladderId],
      now,
    });
    if (retiredId !== undefined) retiredByLadder[ladderId] = retiredId;

    upsertEntry.run(
      ladderId,
      version.id,
      'challenger',
      telemetry.initMillis,
      telemetry.turnMillis,
      telemetry.peakRam,
      telemetry.peakRam,
      now
    );
    entryEvents.recordLadderEntryEvent(db, ladderId, version.id, 'activated', now);
    entries.promoteRemainingActiveToChampion(db, ladderId, version.agentId);
    ensureAgentLadderStats(db, ladderId, version.agentId);
    if (
      retiredByLadder[ladderId] !== undefined &&
      ladder.status !== 'archived' &&
      ladder.status !== 'upcoming'
    ) {
      ratingOps.recomputeLadderRatings(db, ladderId, now, undefined, snapshotBucketAt(now));
    }
  }

  for (const tournamentId of tournamentIds) {
    enrollVersionInTournamentIfOpen(db, tournamentId, version.agentId, version.id);
  }

  return retiredByLadder;
}

const VALID_TRANSITIONS: Record<SmokeStatus, ReadonlySet<Exclude<SmokeStatus, 'pending'>>> = {
  pending: new Set(['staged', 'passed', 'failed', 'discarded', 'quarantined']),
  staged: new Set(['passed', 'discarded', 'quarantined']),
  passed: new Set(['quarantined']),
  failed: new Set(),
  discarded: new Set(),
  quarantined: new Set(),
};

// Retains only the newest `MAX_RETAINED_FAILED_VERSIONS` failed/discarded attempts per project
// and scope (ladder vs tournament) so repeated diagnostic testing bounds `agent_versions` and
// cascading `smoke_diagnostics` storage without perturbing the rolling 3/24h budget. Always pins
// `keepVersionId` first so discarding an older staged tournament version never deletes itself.
function pruneFailedDiagnosticVersions(
  db: DatabaseSync,
  agentId: number,
  ladderIds: readonly string[],
  tournamentIds: readonly string[],
  keepVersionId: number
) {
  const scopes: Array<'ladder' | 'tournament'> = [];
  if (ladderIds.length > 0) scopes.push('ladder');
  if (tournamentIds.length > 0) scopes.push('tournament');
  for (const scope of scopes) {
    const scopeClause = scope === 'ladder' ? "ladders_json != '[]'" : "tournaments_json != '[]'";
    db.prepare(`
      DELETE FROM agent_versions
      WHERE id IN (
        SELECT id
        FROM agent_versions
        WHERE agent_id = ?
          AND smoke_status IN ('failed', 'discarded')
          AND activated_at IS NULL
          AND ${scopeClause}
        ORDER BY
          CASE WHEN id = ? THEN 0 ELSE 1 END ASC,
          submitted_at DESC,
          id DESC
        LIMIT -1 OFFSET ?
      )
    `).run(agentId, keepVersionId, MAX_RETAINED_FAILED_VERSIONS);
  }
}

// Applies smoke-test or quarantine outcomes from the Arena runner:
//   - Scrubs `auth_token_encoding = NULL` immediately on every ladder build and on every
//     terminal/failed/quarantined/discarded status; tournament-only `'staged'`/`'passed'` OCI
//     builds retain their encrypted token until `POST /api/arena/artifacts/:id/archived` or
//     tournament completion (when ephemeral GCP workers no longer need to pull the image).
//   - Persists any attached private diagnostic replays/stderr into `smoke_diagnostics`.
//   - On `'staged'`: records diagnostic results and resets `notified = 0` so `server/discord.ts`
//     notifies the developer to review and explicitly activate or discard the build on `/account/`.
//   - On `'passed'`: promotes any staged `'pending'` team rosters to `'active'`, marks
//     `notified = 1` (owners were already notified when `'staged'`), and enforces the 2-version
//     Champion + Challenger cap per ladder across non-anchor versions by retiring the weakest
//     when a 3rd non-anchor active version enters (anchors always stay active, and retired entries
//     keep their historical edges in the rating graph).
//   - On `'failed'` / `'quarantined'`: discards staged `'pending'` teams and resets `notified = 0`
//     so `server/discord.ts` delivers diagnostic DMs to linked owners.
//   - On `'discarded'`: reverts staged `'pending'` teams back to `'saved'` so VGC rosters are
//     preserved for the developer's next attempt.
export function applySubmissionStatus(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: ApplySubmissionStatusInput
): ApplySubmissionStatusResult {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  return inTransaction(() => {
    const prev = getVersionById(db, input.versionId);
    if (!prev) {
      // Return 409 (not 404) so the runner's FIFO outbox drops stale status reports for wiped
      // versions instead of wedging behind transient proxy-404 retries.
      throw httpError(409, `Unknown versionId ${input.versionId}`);
    }
    const agent = getAgentById(db, prev.agentId)!;
    // Ladder submissions stay locally staged on the Mac mini after diagnostic fetch, so their
    // one-time auth header is always scrubbed immediately. Tournament-only OCI submissions are
    // pulled again when baking ephemeral GCP tournament workers, so they retain credentials while
    // staged/passed until archived or tournament completion.
    const isTournamentOnly = prev.ladders.length === 0 && prev.tournaments.length > 0;
    const retainTournamentAuth =
      isTournamentOnly && (input.smokeStatus === 'staged' || input.smokeStatus === 'passed');
    const scrubAuth = !retainTournamentAuth;
    const resolvedSha = input.sha256 && /^[0-9a-fA-F]{64}$/.test(input.sha256.trim())
      ? input.sha256.trim().toLowerCase()
      : null;
    const isSameStatus = prev.smokeStatus === input.smokeStatus;
    if (!isSameStatus && !VALID_TRANSITIONS[prev.smokeStatus].has(input.smokeStatus)) {
      throw httpError(
        409,
        `Invalid submission status transition from "${prev.smokeStatus}" ` +
          `to "${input.smokeStatus}"`
      );
    }
    const activatedAt = !isSameStatus && input.smokeStatus === 'passed'
      ? (prev.activatedAt ?? now)
      : (prev.activatedAt ?? null);
    const notified = isSameStatus
      ? (prev.notified ? 1 : 0)
      : (input.smokeStatus === 'discarded' || input.smokeStatus === 'passed' ? 1 : 0);

    db.prepare(`
      UPDATE agent_versions
      SET auth_token_encoding = CASE WHEN ? = 1 THEN NULL ELSE auth_token_encoding END,
          sha256 = CASE WHEN sha256 = '' AND ? IS NOT NULL THEN ? ELSE sha256 END,
          smoke_status = ?,
          unpacked_bytes = COALESCE(?, unpacked_bytes),
          smoke_duration_millis = COALESCE(?, smoke_duration_millis),
          smoke_init_millis = COALESCE(?, smoke_init_millis),
          smoke_team_preview_millis = COALESCE(?, smoke_team_preview_millis),
          smoke_turn_millis = COALESCE(?, smoke_turn_millis),
          smoke_peak_ram = COALESCE(?, smoke_peak_ram),
          smoke_error = ?,
          activated_at = ?,
          notified = ?
      WHERE id = ?
    `).run(
      scrubAuth ? 1 : 0,
      resolvedSha,
      resolvedSha,
      input.smokeStatus,
      input.unpackedBytes ?? null,
      input.smokeDurationMillis ?? null,
      input.smokeInitMillis ?? null,
      input.smokeTeamPreviewMillis ?? null,
      input.smokeTurnMillis ?? null,
      input.smokePeakRam ?? null,
      input.smokeError !== undefined ? input.smokeError : (prev.smokeError ?? null),
      activatedAt,
      notified,
      input.versionId
    );

    if (input.diagnostics !== undefined) {
      smokeDiagnostics.replaceForVersion(db, input.versionId, input.diagnostics, now);
    }

    if (isSameStatus) {
      return {
        version: getVersionById(db, input.versionId)!,
        agent,
        retiredByLadder: {},
      };
    }

    const ladderIds = prev.ladders;
    const tournamentIds = prev.tournaments;
    let retiredByLadder: Record<string, number> = {};

    if (input.smokeStatus === 'passed') {
      retiredByLadder = enrollActivatedVersion(
        db,
        prev,
        ladderIds,
        tournamentIds,
        {
          initMillis: input.smokeInitMillis ?? prev.smokeInitMillis ?? 0,
          turnMillis: input.smokeTurnMillis ?? prev.smokeTurnMillis ?? 0,
          peakRam: input.smokePeakRam ?? prev.smokePeakRam ?? 0,
        },
        now
      );
    } else if (input.smokeStatus === 'failed') {
      teams.deletePendingTeams(db, ladderIds, prev.agentId);
      pruneFailedDiagnosticVersions(db, prev.agentId, ladderIds, tournamentIds, prev.id);
    } else if (input.smokeStatus === 'discarded') {
      teams.revertPendingTeamsToSaved(db, ladderIds, prev.agentId);
      pruneFailedDiagnosticVersions(db, prev.agentId, ladderIds, tournamentIds, prev.id);
    } else if (input.smokeStatus === 'quarantined') {
      teams.deletePendingTeams(db, ladderIds, prev.agentId);
      if (tournamentIds.length > 0) {
        db.prepare(`
          DELETE FROM tournament_entrants
          WHERE version_id = ?
            AND tournament_id IN (SELECT id FROM tournaments WHERE status = 'scheduled')
        `).run(prev.id);
      }
      const affected = db.prepare(`
        SELECT ladder_id, matchmaking_weight FROM ladder_entries
        WHERE version_id = ? AND role IN ('champion', 'challenger')
      `).all(prev.id) as Array<{ladder_id: string; matchmaking_weight: number | null}>;
      db.prepare(`
        UPDATE ladder_entries
        SET role = 'quarantined',
            rank_current = NULL,
            rank_min = NULL,
            rank_max = NULL,
            matchmaking_weight = NULL
        WHERE version_id = ? AND role IN ('champion', 'challenger')
      `).run(prev.id);
      const bucketAt = snapshotBucketAt(now);
      for (const row of affected) {
        entryEvents.recordLadderEntryEvent(db, row.ladder_id, prev.id, 'quarantined', now);
        if (row.matchmaking_weight !== null) resetLadderAgentWeightEpoch(db, row.ladder_id);
        entries.promoteRemainingActiveToChampion(db, row.ladder_id, prev.agentId);
        const l = getLadder(db, row.ladder_id);
        if (l && l.status !== 'archived') {
          ratingOps.recomputeLadderRatings(db, row.ladder_id, now, undefined, bucketAt);
        }
      }
    }

    return {version: getVersionById(db, input.versionId)!, agent, retiredByLadder};
  });
}

// Explicit developer activation (`'staged' -> 'passed'`) from `/account/`.
// Verifies ownership, standing, open ladder/tournament windows (tournaments strictly require
// `now < closesAt`), sets `activated_at = now` (starting the 14-day ladder cooldown), promotes
// staged VGC rosters, and enrolls the version into active ladders or scheduled tournaments.
export function activateStagedVersion(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: ActivateStagedVersionInput
): ApplySubmissionStatusResult {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  return inTransaction(() => {
    const prev = getVersionById(db, input.versionId);
    if (!prev) {
      throw httpError(404, `Unknown versionId ${input.versionId}`);
    }
    if (prev.agentId !== input.agentId) {
      throw httpError(403, 'Forbidden.');
    }
    if (prev.smokeStatus !== 'staged') {
      throw httpError(
        409,
        `Version "${prev.version}" is "${prev.smokeStatus}" and cannot be activated.`
      );
    }
    const agent = getAgentById(db, prev.agentId);
    if (!agent || agent.status === 'disabled') {
      throw httpError(403, 'Project is disabled.');
    }
    if (hasBadSmogonStanding(db, prev.agentId)) {
      throw httpError(403, 'Smogon account for this project is not in good standing.');
    }

    const openLadderIds: string[] = [];
    const droppedLadderIds: string[] = [];
    if (prev.ladders.length > 0) {
      if (agent.status !== 'qualified') {
        throw httpError(403, 'Project qualification is pending staff review.');
      }
      const qualifiedSlots = new Set(getAgentLadders(db, prev.agentId));
      let hadQualifiedTarget = false;
      for (const ladderId of prev.ladders) {
        const ladder = getLadder(db, ladderId);
        const isQualified = Boolean(ladder && qualifiedSlots.has(ladder.slot));
        if (isQualified) hadQualifiedTarget = true;
        if (isQualified && (ladder!.status === 'upcoming' || ladder!.status === 'active')) {
          openLadderIds.push(ladderId);
        } else {
          droppedLadderIds.push(ladderId);
        }
      }
      if (!openLadderIds.length) {
        throw httpError(
          hadQualifiedTarget ? 400 : 403,
          hadQualifiedTarget
            ? 'All target ladders for this version have closed to new entries.'
            : `${agent.name} is no longer qualified for any target ladders of this version.`
        );
      }
      const blocks = loadPerLadderBlocks(db, prev.agentId, now);
      for (const ladderId of openLadderIds) {
        const ladder = getLadder(db, ladderId)!;
        const block = getPerLadderBlockReason(ladderId, ladder.name, blocks, now);
        if (block) {
          throw httpError(429, block.reason);
        }
      }
    }

    const openTournamentIds: string[] = [];
    if (prev.tournaments.length > 0) {
      for (const tournamentId of prev.tournaments) {
        const tournament = getTournament(db, tournamentId);
        if (tournament?.status !== 'scheduled') {
          throw httpError(
            400,
            `Tournament "${tournamentId}" is no longer open for entries.`
          );
        }
        const closesAt = getTournamentClosesAt(tournament.startsAt);
        if (now >= closesAt) {
          throw httpError(
            400,
            `Entries for "${tournament.name}" closed at ${formatUtcDateTime(closesAt)}.`
          );
        }
        const existingEntrant = db.prepare(
          'SELECT 1 FROM tournament_entrants WHERE tournament_id = ? AND agent_id = ? LIMIT 1'
        ).get(tournamentId, prev.agentId);
        if (existingEntrant) {
          throw httpError(409, `Already entered in "${tournament.name}".`);
        }
        if (tournament.maxEntrants !== undefined) {
          const entrantRow = db.prepare(
            'SELECT COUNT(*) AS count FROM tournament_entrants WHERE tournament_id = ?'
          ).get(tournamentId) as {count: number};
          if (entrantRow.count >= tournament.maxEntrants) {
            throw httpError(
              409,
              `Entries for "${tournament.name}" are full ` +
                `(${entrantRow.count}/${tournament.maxEntrants} entrants).`
            );
          }
        }
        openTournamentIds.push(tournamentId);
      }
    }

    if (droppedLadderIds.length > 0) {
      teams.revertPendingTeamsToSaved(db, droppedLadderIds, prev.agentId);
    }

    const keepTournamentAuth = openLadderIds.length === 0 && openTournamentIds.length > 0;
    db.prepare(`
      UPDATE agent_versions
      SET smoke_status = 'passed',
          ladders_json = ?,
          auth_token_encoding = CASE WHEN ? = 1 THEN NULL ELSE auth_token_encoding END,
          activated_at = ?,
          notified = 1
      WHERE id = ?
    `).run(
      JSON.stringify(openLadderIds),
      keepTournamentAuth ? 0 : 1,
      now,
      prev.id
    );

    const retiredByLadder = enrollActivatedVersion(
      db,
      prev,
      openLadderIds,
      openTournamentIds,
      {
        initMillis: prev.smokeInitMillis ?? 0,
        turnMillis: prev.smokeTurnMillis ?? 0,
        peakRam: prev.smokePeakRam ?? 0,
      },
      now,
      input.retireByLadder
    );

    return {version: getVersionById(db, prev.id)!, agent, retiredByLadder};
  });
}

// Explicit developer rejection (`'staged' -> 'discarded'`) from `/account/`.
// Leaves live ladders untouched, restores any staged `'pending'` VGC team pastes back to `'saved'`,
// and counts toward the rolling 24h retry budget (`MAX_FAILED_SMOKE_TESTS`).
export function discardStagedVersion(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: DiscardStagedVersionInput
): AgentVersionRow {
  return inTransaction(() => {
    const prev = getVersionById(db, input.versionId);
    if (!prev) {
      throw httpError(404, `Unknown versionId ${input.versionId}`);
    }
    if (prev.agentId !== input.agentId) {
      throw httpError(403, 'Forbidden.');
    }
    if (prev.smokeStatus !== 'staged') {
      throw httpError(
        409,
        `Version "${prev.version}" is "${prev.smokeStatus}" and cannot be discarded.`
      );
    }

    db.prepare(`
      UPDATE agent_versions
      SET smoke_status = 'discarded',
          auth_token_encoding = NULL,
          notified = 1
      WHERE id = ?
    `).run(prev.id);

    teams.revertPendingTeamsToSaved(db, prev.ladders, prev.agentId);
    pruneFailedDiagnosticVersions(db, prev.agentId, prev.ladders, prev.tournaments, prev.id);
    return getVersionById(db, prev.id)!;
  });
}

// Permanently deletes an unplayed `agent_versions` row and its dependent zero-match rows so staff
// can reclaim a version label, refund its cooldown/smoke budget, and trigger automatic runner
// cleanup of its hot/cold bundles without disturbing `sqlite_sequence` or played match history.
export function wipeVersion(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  versionId: number,
  now = Math.floor(Date.now() / 1000)
): WipeVersionResult {
  return inTransaction(() => {
    const ver = getVersionById(db, versionId);
    if (!ver) {
      throw httpError(404, `Unknown versionId ${versionId}`);
    }
    const agent = getAgentById(db, ver.agentId);
    if (!agent) {
      throw httpError(404, `Unknown agentId ${ver.agentId}`);
    }
    if (ver.smokeStatus === 'pending') {
      throw httpError(
        409,
        `Version "${ver.version}" is pending diagnostic testing and cannot be wiped.`
      );
    }

    const hasMatch = db.prepare(`
      SELECT 1 FROM matches WHERE p1_version_id = ? OR p2_version_id = ? LIMIT 1
    `).get(versionId, versionId);
    const hasPair = db.prepare(`
      SELECT 1 FROM pair_aggregates WHERE low_version_id = ? OR high_version_id = ? LIMIT 1
    `).get(versionId, versionId);
    const entryRows = db.prepare(`
      SELECT le.ladder_id, le.matches, le.is_anchor, l.status AS ladder_status, l.team
      FROM ladder_entries le
      JOIN ladders l ON l.id = le.ladder_id
      WHERE le.version_id = ?
    `).all(versionId) as Array<{
      ladder_id: string;
      matches: number;
      is_anchor: number;
      ladder_status: string;
      team: string;
    }>;
    if (hasMatch || hasPair || entryRows.some(r => r.matches > 0)) {
      throw httpError(
        409,
        `Version "${ver.version}" has played ladder matches and cannot be wiped.`
      );
    }
    if (entryRows.some(r => r.is_anchor === 1)) {
      throw httpError(
        409,
        `Version "${ver.version}" is pinned as a ladder anchor and cannot be wiped.`
      );
    }
    if (entryRows.some(r => r.ladder_status !== 'upcoming')) {
      throw httpError(
        409,
        `Version "${ver.version}" is enrolled on a live or archived ladder and cannot be wiped.`
      );
    }

    const hasTourneyMatch = db.prepare(`
      SELECT 1 FROM tournament_matches WHERE p1_version_id = ? OR p2_version_id = ? LIMIT 1
    `).get(versionId, versionId);
    if (hasTourneyMatch) {
      throw httpError(
        409,
        `Version "${ver.version}" has played tournament matches and cannot be wiped.`
      );
    }
    const lockedTourney = db.prepare(`
      SELECT 1 FROM tournament_entrants te
      JOIN tournaments t ON t.id = te.tournament_id
      WHERE te.version_id = ? AND t.status IN ('running', 'completed')
      LIMIT 1
    `).get(versionId);
    if (lockedTourney) {
      throw httpError(
        409,
        `Version "${ver.version}" is entered in a running or completed tournament and ` +
          'cannot be wiped.'
      );
    }
    const peakRef = db.prepare(
      'SELECT 1 FROM agent_ladder_stats WHERE max_elo_version_id = ? LIMIT 1'
    ).get(versionId);
    if (peakRef) {
      throw httpError(
        409,
        `Version "${ver.version}" is referenced by ladder peak stats and cannot be wiped.`
      );
    }

    const touchedLadderIds = new Set<string>([
      ...ver.ladders,
      ...entryRows.map(r => r.ladder_id),
    ]);

    db.prepare('DELETE FROM rating_snapshots WHERE version_id = ?').run(versionId);
    db.prepare('DELETE FROM ladder_entries WHERE version_id = ?').run(versionId);
    db.prepare('DELETE FROM tournament_entrants WHERE version_id = ?').run(versionId);
    db.prepare('DELETE FROM smoke_diagnostics WHERE version_id = ?').run(versionId);
    db.prepare('DELETE FROM agent_versions WHERE id = ?').run(versionId);

    if (ver.smokeStatus === 'staged') {
      teams.revertPendingTeamsToSaved(db, ver.ladders, ver.agentId);
    }

    const inFlightLadders = new Set<string>();
    const inFlightRows = db.prepare(`
      SELECT ladders_json FROM agent_versions
      WHERE agent_id = ? AND smoke_status IN ('pending', 'staged')
    `).all(ver.agentId) as Array<{ladders_json: string}>;
    for (const r of inFlightRows) {
      for (const lid of JSON.parse(r.ladders_json) as string[]) {
        inFlightLadders.add(lid);
      }
    }

    for (const ladderId of touchedLadderIds) {
      const ladder = getLadder(db, ladderId);
      if (ladder?.team !== 'pools' || ladder.status !== 'upcoming') continue;
      const hasEntry = db.prepare(`
        SELECT 1 FROM ladder_entries le
        JOIN agent_versions av ON av.id = le.version_id
        WHERE le.ladder_id = ? AND av.agent_id = ?
        LIMIT 1
      `).get(ladderId, ver.agentId);
      if (hasEntry) continue;
      if (inFlightLadders.has(ladderId)) {
        teams.demoteActiveTeamsToPending(db, ladderId, ver.agentId);
      } else {
        teams.revertActiveTeamsToSaved(db, ladderId, ver.agentId);
      }
    }

    const bucketAt = snapshotBucketAt(now);
    for (const row of entryRows) {
      const ladder = getLadder(db, row.ladder_id);
      if (ladder && ladder.status !== 'archived') {
        entries.promoteRemainingActiveToChampion(db, row.ladder_id, ver.agentId);
        ratingOps.recomputeLadderRatings(db, row.ladder_id, now, undefined, bucketAt);
      }
      const remainingEntries = db.prepare(`
        SELECT 1 FROM ladder_entries le
        JOIN agent_versions av ON av.id = le.version_id
        WHERE le.ladder_id = ? AND av.agent_id = ?
        LIMIT 1
      `).get(row.ladder_id, ver.agentId);
      if (!remainingEntries) {
        db.prepare(`
          DELETE FROM agent_ladder_stats
          WHERE agent_id = ? AND ladder_id = ?
            AND best_rank IS NULL
            AND max_elo IS NULL
            AND max_gxe IS NULL
            AND top1_total_seconds = 0
            AND top10_total_seconds = 0
            AND top100_total_seconds = 0
        `).run(ver.agentId, row.ladder_id);
      }
    }

    return {version: ver, agent};
  });
}

export function quarantineVersion(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentSlug: string,
  version: string,
  reason?: string,
  now = Math.floor(Date.now() / 1000)
): ApplySubmissionStatusResult {
  const ver = getVersionBySlugAndLabel(db, agentSlug, version);
  if (!ver) {
    throw new Error(`Version "${version}" not found for agent "${agentSlug}"`);
  }
  return applySubmissionStatus(db, inTransaction, {
    versionId: ver.id,
    smokeStatus: 'quarantined',
    smokeError: reason ?? ver.smokeError,
    now,
  });
}

export function unquarantineVersion(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentSlug: string,
  version: string,
  now = Math.floor(Date.now() / 1000)
): AgentVersionRow {
  return inTransaction(() => {
    const ver = getVersionBySlugAndLabel(db, agentSlug, version);
    if (!ver) {
      throw new Error(`Version "${version}" not found for agent "${agentSlug}"`);
    }
    if (ver.smokeStatus !== 'quarantined') {
      throw new Error(
        `Version "${version}" for agent "${agentSlug}" is not quarantined ` +
        `(current status: ${ver.smokeStatus})`
      );
    }
    if (ver.activatedAt === undefined) {
      throw new Error(
        `Version "${version}" for agent "${agentSlug}" never passed diagnostic testing ` +
        'and cannot be unquarantined'
      );
    }

    db.prepare(
      `UPDATE agent_versions
       SET smoke_status = 'passed',
           smoke_error = NULL,
           activated_at = COALESCE(activated_at, ?),
           notified = 1
       WHERE id = ?`
    ).run(now, ver.id);

    const quarantinedRows = db.prepare(`
      SELECT ladder_id FROM ladder_entries
      WHERE version_id = ? AND role = 'quarantined'
    `).all(ver.id) as Array<{ladder_id: string}>;

    const ladderIds = quarantinedRows.length > 0
      ? quarantinedRows.map(r => r.ladder_id)
      : ver.ladders;

    const bucketAt = snapshotBucketAt(now);
    for (const ladderId of ladderIds) {
      const ladder = getLadder(db, ladderId);
      if (!ladder) continue;
      if (ladder.status === 'archived') {
        const res = db.prepare(`
          UPDATE ladder_entries
          SET role = 'retired',
              retired_at = COALESCE(retired_at, ?),
              crashes = 0,
              timeouts = 0,
              ooms = 0,
              invalid_choices = 0,
              invalid_cant_move = 0,
              invalid_cant_switch = 0,
              invalid_target = 0,
              invalid_other = 0
          WHERE ladder_id = ? AND version_id = ? AND role = 'quarantined'
        `).run(now, ladderId, ver.id);
        if (res.changes > 0) {
          const row = db.prepare(
            'SELECT retired_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
          ).get(ladderId, ver.id) as {retired_at: number | null} | undefined;
          entryEvents.recordLadderEntryEvent(
            db,
            ladderId,
            ver.id,
            'retired',
            row?.retired_at ?? now
          );
        }
        continue;
      }

      const selfEntry = db.prepare(
        'SELECT is_anchor FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
      ).get(ladderId, ver.id) as {is_anchor: number} | undefined;
      const isSelfAnchor = selfEntry?.is_anchor === 1;

      const otherNonAnchorActive = db.prepare(`
        SELECT le.version_id
        FROM ladder_entries le
        JOIN agent_versions av ON av.id = le.version_id
        WHERE le.ladder_id = ?
          AND av.agent_id = ?
          AND le.version_id != ?
          AND le.role IN ('champion', 'challenger')
          AND le.is_anchor = 0
      `).all(ladderId, ver.agentId, ver.id) as Array<{version_id: number}>;

      const nextRole: entries.EntryRole = !isSelfAnchor && otherNonAnchorActive.length >= 2
        ? 'retired'
        : otherNonAnchorActive.length === 0
          ? 'champion'
          : 'challenger';
      const retiredAt = nextRole === 'retired' ? now : null;

      db.prepare(`
        INSERT INTO ladder_entries (ladder_id, version_id, role, started_at, retired_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(ladder_id, version_id) DO UPDATE SET
          role = excluded.role,
          retired_at = excluded.retired_at,
          crashes = 0,
          timeouts = 0,
          ooms = 0,
          invalid_choices = 0,
          invalid_cant_move = 0,
          invalid_cant_switch = 0,
          invalid_target = 0,
          invalid_other = 0
      `).run(ladderId, ver.id, nextRole, now, retiredAt);
      entryEvents.recordLadderEntryEvent(
        db,
        ladderId,
        ver.id,
        nextRole === 'retired' ? 'retired' : 'restored',
        now
      );

      ensureAgentLadderStats(db, ladderId, ver.agentId);

      if (nextRole !== 'retired') {
        ratingOps.recomputeLadderRatings(db, ladderId, now, undefined, bucketAt);
      }
    }

    for (const tournamentId of ver.tournaments) {
      enrollVersionInTournamentIfOpen(db, tournamentId, ver.agentId, ver.id, now);
    }

    return getVersionById(db, ver.id)!;
  });
}
