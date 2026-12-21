require('source-map-support').install();

import polka from 'polka';

import {Database, combineInfoStatus} from '../db';
import type * as db from '../db';
import * as util from '../static/util';

import type {WatchdogAlert} from './arena';
import {
  AnnounceGuild,
  AnnounceOptions,
  AnnounceResult,
  ResolveMentionsResult,
  ResolvedMention,
  announce,
  formatMessage,
  formatTournamentEventDescription,
  loadRoleAliases,
  resolveMentions,
  syncMessages,
  syncPins,
  syncTournamentEvents,
  tournamentEventUrl,
} from './discord/announce';
import {
  AGENT_ROLE_PREFIX,
  ActionRowComponent,
  Application,
  ButtonComponent,
  COMMANDS,
  Command,
  CommandOption,
  Config,
  Embed,
  FaqEntry,
  GuildCache,
  GuildChannel,
  GuildMember,
  GuildRole,
  GuildScheduledEvent,
  Interaction,
  InteractionResult,
  Leader,
  LiveMatchSnapshot,
  LiveTournamentGameSnapshot,
  Message,
  MessageBody,
  Owner,
  PendingFaqReply,
  Poll,
  SITES,
  STAFF_ALERT_COOLDOWN_SECONDS,
  StaffAlert,
  StringSelectComponent,
  StringSelectOption,
  User,
  WATCH_DM_MAX_AGE_MILLIS,
  appendCodeBlockWithinLimit,
  discordRequest,
  fetchGuildChannels,
  fetchGuildMembers,
  fetchGuildRoles,
  fetchGuildScheduledEvents,
  fetchLeaders,
  findMember,
  formatStaffAlertDm,
  formatWatchdogDm,
  loadConfig,
  loadGlossary,
  normalizeAgentRoleId,
  notifyStaffAlert,
  notifyWatchdogAlert,
  ownerOf,
  resolveStaffAlert,
  sendDirectMessage,
} from './discord/client';
import {
  DiskStat,
  HealthCheckOptions,
  checkSystemHealth,
  clearSyncTaskFailure,
  trackSyncTaskFailure,
} from './discord/health';
import {
  FaqReplyGuard,
  InteractionContext,
  autocompleteFaq,
  autocompleteGlossary,
  autocompleteWatchAgents,
  autocompleteWatchEvents,
  completeFaqReply,
  formatFaq,
  formatFaqReply,
  formatGlossary,
  formatGlossaryReply,
  formatLiveMatchWatchDm,
  formatLiveTournamentWatchDm,
  formatWatchArmCustomId,
  formatWatchLabel,
  handleInteraction,
  lookupFaq,
  lookupGlossary,
  notifyLiveMatch,
  notifyLiveTournamentGame,
  parseMessageTarget,
  verifySignature,
} from './discord/interactions';

export {
  COMMANDS,
  FaqReplyGuard,
  STAFF_ALERT_COOLDOWN_SECONDS,
  announce,
  autocompleteFaq,
  autocompleteGlossary,
  autocompleteWatchAgents,
  autocompleteWatchEvents,
  checkSystemHealth,
  completeFaqReply,
  fetchGuildChannels,
  fetchGuildMembers,
  fetchGuildRoles,
  fetchGuildScheduledEvents,
  fetchLeaders,
  findMember,
  formatFaq,
  formatFaqReply,
  formatGlossary,
  formatGlossaryReply,
  formatLiveMatchWatchDm,
  formatLiveTournamentWatchDm,
  formatMessage,
  formatStaffAlertDm,
  formatTournamentEventDescription,
  formatWatchArmCustomId,
  formatWatchLabel,
  formatWatchdogDm,
  handleInteraction,
  loadConfig,
  loadGlossary,
  loadRoleAliases,
  lookupFaq,
  lookupGlossary,
  notifyLiveMatch,
  notifyLiveTournamentGame,
  notifyStaffAlert,
  notifyWatchdogAlert,
  ownerOf,
  parseMessageTarget,
  resolveMentions,
  resolveStaffAlert,
  sendDirectMessage,
  syncMessages,
  syncPins,
  syncTournamentEvents,
  tournamentEventUrl,
  verifySignature,
};
export type {
  ActionRowComponent,
  AnnounceGuild,
  AnnounceOptions,
  AnnounceResult,
  Application,
  ButtonComponent,
  Command,
  CommandOption,
  Config,
  DiskStat,
  Embed,
  FaqEntry,
  GuildCache,
  GuildChannel,
  GuildMember,
  GuildRole,
  GuildScheduledEvent,
  HealthCheckOptions,
  Interaction,
  InteractionContext,
  InteractionResult,
  Leader,
  LiveMatchSnapshot,
  LiveTournamentGameSnapshot,
  Message,
  MessageBody,
  Owner,
  PendingFaqReply,
  Poll,
  ResolveMentionsResult,
  ResolvedMention,
  StaffAlert,
  StringSelectComponent,
  StringSelectOption,
  User,
};

const MAX_INTERACTION_BYTES = 64 * 1024;
const CYCLE_MILLIS = 60_000;
const inFlightVersionDms = new Set<number>();

// Syncs external partner ladder #1 roles (vgc.bot / pkmn.bot). Guild members and roles are
// fetched lazily only when needed to resolve or update a ladder's leader.
export async function syncRoles(
  token: string,
  vgcToken: string,
  config: Config,
  state: Map<string, string | undefined>,
  cache: GuildCache = {},
  errors?: unknown[]
) {
  let {members} = cache;
  const {roles} = cache;
  const leaders: Leader[] = [];
  for (const site of SITES) {
    try {
      leaders.push(...await fetchLeaders(site, vgcToken));
    } catch (err) {
      errors?.push(err);
      console.error(`Error fetching leaders from ${site}:`, err);
    }
  }
  const cachedRoles = state.get('roles');
  let resolvedRoles = roles ?? (cachedRoles ? JSON.parse(cachedRoles) as GuildRole[] : undefined);
  if (roles) state.set('roles', JSON.stringify(roles));

  for (const leader of leaders) {
    const roleId = config.ladders[leader.ladder];
    if (!roleId) continue;
    if (!resolvedRoles && leader.agent && !leader.owner?.discordId) {
      try {
        resolvedRoles = await fetchGuildRoles(token, config.guild);
        state.set('roles', JSON.stringify(resolvedRoles));
      } catch (err) {
        errors?.push(err);
        console.error(`[${leader.ladder}] Error fetching guild roles:`, err);
      }
    }
    const owner = ownerOf(leader, resolvedRoles);
    const key = owner && JSON.stringify(owner);
    if (state.has(leader.ladder) && state.get(leader.ladder) === key) continue;

    try {
      members ??= await fetchGuildMembers(token, config.guild);
      const fallbackOwner = owner && 'role' in owner ? ownerOf(leader) : undefined;
      const target = owner && (
        findMember(members, owner) ??
        (fallbackOwner && findMember(members, fallbackOwner))
      );

      for (const member of members) {
        if (member.roles.includes(roleId) && member.user.id !== target?.user.id) {
          await discordRequest(
            token,
            `/guilds/${config.guild}/members/${member.user.id}/roles/${roleId}`,
            {method: 'DELETE'}
          );
          member.roles = member.roles.filter(r => r !== roleId);
          console.log(`[${leader.ladder}] Removed role ${roleId} from ${member.user.username}`);
        }
      }

      if (target && !target.roles.includes(roleId)) {
        await discordRequest(
          token,
          `/guilds/${config.guild}/members/${target.user.id}/roles/${roleId}`,
          {method: 'PUT'}
        );
        target.roles.push(roleId);
        const who = `${target.user.username} (${leader.agent?.name})`;
        console.log(`[${leader.ladder}] Assigned role ${roleId} to ${who}`);
      } else if (owner && !target) {
        const who = 'id' in owner ? owner.id : 'role' in owner ? `role ${owner.role}` : owner.name;
        console.log(`[${leader.ladder}] ${who} is not in the server`);
      }

      if (!owner || target) {
        state.set(leader.ladder, key);
      } else {
        state.delete(leader.ladder);
        if (!roles) state.delete('roles');
      }
    } catch (err) {
      errors?.push(err);
      console.error(`[${leader.ladder}] Error syncing role:`, err);
    }
  }
}

export interface AgentDiscordMember {
  discordId: string;
  discordUsername: string;
}

// Matches active registered Arena projects against `🤖 <Project>` Discord guild roles in memory.
// Used for `/admin` display and Arena Discord role sync (Competitor + #1 ladder crowns) without
// persisting role guesses into SQLite or opting anyone into system DMs.
export function matchAgentDiscordMembers(
  db: db.Database,
  members: GuildMember[],
  roles: GuildRole[]
): Map<number, AgentDiscordMember[]> {
  const roleIdsByAgentKey = new Map<string, string[]>();
  for (const role of roles) {
    if (role.tags?.bot_id || !role.name.startsWith(AGENT_ROLE_PREFIX)) continue;
    const key = normalizeAgentRoleId(role.name.slice(AGENT_ROLE_PREFIX.length));
    if (!key) continue;
    let list = roleIdsByAgentKey.get(key);
    if (!list) {
      list = [];
      roleIdsByAgentKey.set(key, list);
    }
    list.push(role.id);
  }

  const membersByRoleId = new Map<string, GuildMember[]>();
  for (const member of members) {
    if (member.user.bot) continue;
    for (const roleId of member.roles) {
      let list = membersByRoleId.get(roleId);
      if (!list) {
        list = [];
        membersByRoleId.set(roleId, list);
      }
      list.push(member);
    }
  }

  const out = new Map<number, AgentDiscordMember[]>();
  for (const agent of db.getAllActiveAgents()) {
    const matchingRoleIds = roleIdsByAgentKey.get(normalizeAgentRoleId(agent.name));
    if (!matchingRoleIds) continue;
    const byId = new Map<string, AgentDiscordMember>();
    for (const roleId of matchingRoleIds) {
      for (const member of membersByRoleId.get(roleId) ?? []) {
        byId.set(member.user.id, {
          discordId: member.user.id,
          discordUsername: member.user.username,
        });
      }
    }
    if (byId.size > 0) {
      out.set(
        agent.id,
        [...byId.values()].sort(
          (a, b) =>
            a.discordUsername.toLowerCase().localeCompare(b.discordUsername.toLowerCase()) ||
            a.discordId.localeCompare(b.discordId)
        )
      );
    }
  }
  return out;
}

// Syncs pkmn.ai Arena Competitor and #1 ladder leader roles directly from SQLite and (when guild
// roles are supplied) live `🤖 <Project>` role holders. Unlike external partner ladders, Arena
// projects can have multiple co-owners, so every manually linked owner in `developers` and every
// guild member inferred via a matching `🤖 <Project>` role receives the corresponding Discord role
// (while system DMs remain strictly opt-in via `developers.discord_id`).
export async function syncArenaRoles(
  db: db.Database,
  token: string,
  config: Config,
  state: Map<string, string | undefined>,
  members?: GuildMember[],
  roles?: GuildRole[],
  errors?: unknown[]
): Promise<GuildMember[] | undefined> {
  const roleMembersByAgent = members && roles
    ? matchAgentDiscordMembers(db, members, roles)
    : undefined;
  const devsByAgent = roleMembersByAgent ? db.getDevelopersByAgent() : undefined;
  const hasEligibleOwners = (agentId: number): boolean => {
    const devs = devsByAgent?.get(agentId);
    return Boolean(devs && devs.length > 0 && devs.every(d => d.smogonStanding !== 'bad'));
  };

  const assignments: Array<{
    stateKey: string;
    label: string;
    roleId: string;
    targetIds: string[];
    agentName?: string;
  }> = [];

  if (config.competitor) {
    const targetIds = [...db.getCompetitorDiscordIds()];
    if (roleMembersByAgent) {
      for (const agent of db.getAllActiveAgents()) {
        if (agent.status !== 'qualified' || !hasEligibleOwners(agent.id)) continue;
        for (const m of roleMembersByAgent.get(agent.id) ?? []) {
          targetIds.push(m.discordId);
        }
      }
    }
    assignments.push({
      stateKey: 'arena:competitor',
      label: 'arena:competitor',
      roleId: config.competitor,
      targetIds,
    });
  }

  for (const target of db.getArenaLadderRoleTargets()) {
    const targetIds = [...target.discordIds];
    if (
      roleMembersByAgent &&
      target.agentId !== undefined &&
      hasEligibleOwners(target.agentId)
    ) {
      for (const m of roleMembersByAgent.get(target.agentId) ?? []) {
        targetIds.push(m.discordId);
      }
    }
    assignments.push({
      stateKey: `arena:ladder:${target.discordRole}`,
      label: `arena:${target.slot}`,
      roleId: target.discordRole,
      targetIds,
      agentName: target.agentName,
    });
  }

  for (const item of assignments) {
    const sortedIds = [...new Set(item.targetIds)].sort();
    const key = JSON.stringify(sortedIds);
    if (state.has(item.stateKey) && state.get(item.stateKey) === key) continue;

    try {
      members ??= await fetchGuildMembers(token, config.guild);
      const memberById = new Map(members.map(m => [m.user.id, m]));
      const presentIds = new Set(sortedIds.filter(id => memberById.has(id)));
      const missingIds = sortedIds.filter(id => !memberById.has(id));

      for (const member of members) {
        if (member.roles.includes(item.roleId) && !presentIds.has(member.user.id)) {
          await discordRequest(
            token,
            `/guilds/${config.guild}/members/${member.user.id}/roles/${item.roleId}`,
            {method: 'DELETE'}
          );
          member.roles = member.roles.filter(r => r !== item.roleId);
          console.log(`[${item.label}] Removed role ${item.roleId} from ${member.user.username}`);
        }
      }

      for (const userId of presentIds) {
        const target = memberById.get(userId)!;
        if (!target.roles.includes(item.roleId)) {
          await discordRequest(
            token,
            `/guilds/${config.guild}/members/${target.user.id}/roles/${item.roleId}`,
            {method: 'PUT'}
          );
          target.roles.push(item.roleId);
          const who = item.agentName
            ? `${target.user.username} (${item.agentName})`
            : target.user.username;
          console.log(`[${item.label}] Assigned role ${item.roleId} to ${who}`);
        }
      }

      if (missingIds.length === 0) {
        state.set(item.stateKey, key);
      } else {
        for (const missingId of missingIds) {
          console.log(`[${item.label}] ${missingId} is not in the server`);
        }
        state.delete(item.stateKey);
      }
    } catch (err) {
      errors?.push(err);
      console.error(`[${item.label}] Error syncing role:`, err);
    }
  }

  return members;
}

function formatSmokeStatsSummary(input: {
  smokeDurationMillis?: number;
  smokeInitMillis?: number;
  smokeTeamPreviewMillis?: number;
  smokeTurnMillis?: number;
  smokePeakRam?: number;
  smokeInfoStatus?: db.InfoStatus;
}): string | undefined {
  const parts: string[] = [];
  if (input.smokeDurationMillis !== undefined) {
    parts.push(`${(input.smokeDurationMillis / 1000).toFixed(1)}s`);
  }
  if (input.smokeInitMillis !== undefined) {
    parts.push(`${input.smokeInitMillis}ms init`);
  }
  if (input.smokeTeamPreviewMillis !== undefined) {
    parts.push(`${input.smokeTeamPreviewMillis}ms team`);
  }
  if (input.smokeTurnMillis !== undefined) {
    parts.push(`${input.smokeTurnMillis}ms/turn`);
  }
  if (input.smokePeakRam !== undefined) {
    parts.push(`${input.smokePeakRam.toLocaleString('en-US')} MiB`);
  }
  if (input.smokeInfoStatus !== undefined) {
    parts.push(
      input.smokeInfoStatus === 'full'
        ? '/info'
        : input.smokeInfoStatus === 'partial'
          ? '/info (partial)'
          : 'no /info'
    );
  }
  return parts.length ? parts.join(' · ') : undefined;
}

function formatTargetsPhrase(
  ladderLabels: readonly string[],
  tournamentLabels: readonly string[] = []
): string {
  const parts: string[] = [];
  if (ladderLabels.length) parts.push(`on \`${ladderLabels.join(', ')}\``);
  if (tournamentLabels.length) parts.push(`for \`${tournamentLabels.join(', ')}\``);
  return parts.length ? ` ${parts.join(' and ')}` : '';
}

const ACCOUNT_LINK = '[pkmn.ai/account](<https://pkmn.ai/account/>)';

export function formatSubmissionDm(input: {
  agentName: string;
  version: string;
  smokeStatus: db.NotifiableSmokeStatus;
  ladderLabels: string[];
  tournamentLabels?: string[];
  smokeError?: string;
  smokeDurationMillis?: number;
  smokeInitMillis?: number;
  smokeTeamPreviewMillis?: number;
  smokeTurnMillis?: number;
  smokePeakRam?: number;
  smokeInfoStatus?: db.InfoStatus;
}): string {
  const targetsPart = formatTargetsPhrase(input.ladderLabels, input.tournamentLabels);
  const tournamentOnly = input.ladderLabels.length === 0 && Boolean(input.tournamentLabels?.length);
  if (input.smokeStatus === 'staged') {
    const stats = formatSmokeStatsSummary(input);
    const statsPart = stats ? ` (\`${stats}\`)` : '';
    return (
      `**${input.agentName}** (\`${input.version}\`) passed its diagnostic test` +
      `${targetsPart}${statsPart}. Review the replay and stderr log, then activate or discard ` +
      `it at ${ACCOUNT_LINK}.`
    );
  }
  const header = input.smokeStatus === 'quarantined'
    ? `**${input.agentName}** (\`${input.version}\`) has been ` +
      `**quarantined**${targetsPart}${tournamentOnly ? '' : ' and paused from matchmaking'}. ` +
      `See ${ACCOUNT_LINK} for details.`
    : `**${input.agentName}** (\`${input.version}\`) failed its diagnostic test${targetsPart}. ` +
      (tournamentOnly
        ? `See ${ACCOUNT_LINK} for full logs.`
        : 'Failed diagnostic tests do not trigger the 14-day cooldown — ' +
          `see ${ACCOUNT_LINK} for full logs.`);
  return appendCodeBlockWithinLimit(header, input.smokeError);
}

export function formatEligibilityDm(input: {
  agentName: string;
  ladderLabels: readonly string[];
  hasPriorVersion: boolean;
}): string {
  const versionPhrase = input.hasPriorVersion ? 'a new version' : 'a version';
  const targetsPart = formatTargetsPhrase(input.ladderLabels);
  return (
    `**${input.agentName}** is now eligible to submit ${versionPhrase}` +
    `${targetsPart}. Submit at ${ACCOUNT_LINK}.`
  );
}

export function formatStaffQuarantineDm(input: {
  agentName: string;
  agentSlug: string;
  version: string;
  ladderLabels: string[];
  tournamentLabels?: string[];
  ownersNotified: number;
  ownersTotal: number;
  smokeError?: string;
}): string {
  const targetsPart = formatTargetsPhrase(input.ladderLabels, input.tournamentLabels);
  const header =
    `**${input.agentName}** (\`${input.agentSlug}\` \`${input.version}\`) ` +
    `was **quarantined**${targetsPart} ` +
    `(owners DM'd: ${input.ownersNotified}/${input.ownersTotal}).`;
  return appendCodeBlockWithinLimit(header, input.smokeError);
}

function resolveTargetLabels(
  db: db.Database,
  ladderIds: readonly string[],
  tournamentIds: readonly string[] = []
): {ladderLabels: string[]; tournamentLabels: string[]} {
  return {
    ladderLabels: ladderIds.map(id => db.getLadder(id)?.name ?? id),
    tournamentLabels: tournamentIds.map(id => db.getTournament(id)?.name ?? `Tournament #${id}`),
  };
}

interface DmContext {
  db: db.Database;
  token: string;
  config: Config;
  state: Map<string, string | undefined>;
  errors?: unknown[];
}

async function dispatchVersionDm(
  ctx: DmContext,
  item: db.PendingVersionDmRow,
  notifyStaffIfNoOwners: boolean
): Promise<boolean> {
  const {db, token, config, state} = ctx;
  if (inFlightVersionDms.has(item.versionId)) return false;
  const latest = db.getVersionById(item.versionId);
  if (!latest || latest.notified) return false;

  inFlightVersionDms.add(item.versionId);
  try {
    const {ladderLabels, tournamentLabels} = resolveTargetLabels(
      db,
      item.ladders,
      item.tournaments
    );
    const notifiedOwners = new Set<string>();
    let blockedCount = 0;
    let errorCount = 0;

    const blockedKey = `dm-blocked:${item.versionId}:${item.ownerDiscordIds.join(',')}`;
    if (item.ownerDiscordIds.length > 0 && state.get(blockedKey) !== '1') {
      const ownerMessage = formatSubmissionDm({
        agentName: item.agentName,
        version: item.version,
        smokeStatus: item.smokeStatus,
        ladderLabels,
        tournamentLabels,
        smokeError: item.smokeError,
        smokeDurationMillis: item.smokeDurationMillis,
        smokeInitMillis: item.smokeInitMillis,
        smokeTeamPreviewMillis: item.smokeTeamPreviewMillis,
        smokeTurnMillis: item.smokeTurnMillis,
        smokePeakRam: item.smokePeakRam,
        smokeInfoStatus: item.smokeInfoStatus,
      });

      for (const ownerId of item.ownerDiscordIds) {
        try {
          const outcome = await sendDirectMessage(token, ownerId, ownerMessage, state);
          if (outcome === 'sent') {
            notifiedOwners.add(ownerId);
          } else {
            blockedCount++;
          }
        } catch (err) {
          errorCount++;
          ctx.errors?.push(err);
          console.error(
            `Error sending submission DM to ${ownerId} for version ${item.versionId}:`,
            err
          );
        }
      }

      if (notifiedOwners.size > 0) {
        db.markVersionNotified(item.versionId);
        state.delete(blockedKey);
      } else if (blockedCount === item.ownerDiscordIds.length && errorCount === 0) {
        // Avoid hammering Discord every 60s when all linked owners have DMs disabled; key includes
        // ownerDiscordIds so newly linked co-owners still trigger a fresh delivery attempt.
        state.set(blockedKey, '1');
      }
    }

    let staffNotified = false;
    const staffKey = `dm-staff:${item.versionId}`;
    if (
      item.smokeStatus === 'quarantined' &&
      config.staff?.length &&
      state.get(staffKey) !== '1' &&
      (notifiedOwners.size > 0 || notifyStaffIfNoOwners)
    ) {
      const staffMessage = formatStaffQuarantineDm({
        agentName: item.agentName,
        agentSlug: item.agentSlug,
        version: item.version,
        ladderLabels,
        tournamentLabels,
        ownersNotified: notifiedOwners.size,
        ownersTotal: item.ownerDiscordIds.length,
        smokeError: item.smokeError,
      });
      let staffError = false;
      for (const staffId of config.staff) {
        if (notifiedOwners.has(staffId)) continue;
        try {
          const outcome = await sendDirectMessage(token, staffId, staffMessage, state);
          if (outcome === 'sent') staffNotified = true;
        } catch (err) {
          staffError = true;
          ctx.errors?.push(err);
          console.error(`Error sending quarantine staff DM to ${staffId}:`, err);
        }
      }
      if (!staffError) {
        state.set(staffKey, '1');
      }
    }

    return notifiedOwners.size > 0 || staffNotified;
  } finally {
    inFlightVersionDms.delete(item.versionId);
  }
}

export async function notifySubmissionStatus(
  db: db.Database,
  token: string,
  config: Config,
  result: db.ApplySubmissionStatusResult,
  state = new Map<string, string | undefined>()
): Promise<boolean> {
  const status = result.version.smokeStatus;
  if (status === 'pending' || status === 'discarded' || status === 'passed') return false;
  if (result.version.notified) return false;

  const ownerDiscordIds = db.getVersionOwnerDiscordIds(
    result.agent.id,
    result.version.developerId
  );
  const diags = db.getSmokeDiagnosticsForVersion(result.version.id);
  const smokeInfoStatus = combineInfoStatus(diags.map(d => d.infoStatus));
  return dispatchVersionDm(
    {db, token, config, state},
    {
      versionId: result.version.id,
      agentId: result.agent.id,
      agentSlug: result.agent.slug,
      agentName: result.agent.name,
      version: result.version.version,
      smokeStatus: status,
      smokeError: result.version.smokeError,
      smokeDurationMillis: result.version.smokeDurationMillis,
      smokeInitMillis: result.version.smokeInitMillis,
      smokeTeamPreviewMillis: result.version.smokeTeamPreviewMillis,
      smokeTurnMillis: result.version.smokeTurnMillis,
      smokePeakRam: result.version.smokePeakRam,
      ...(smokeInfoStatus !== undefined ? {smokeInfoStatus} : {}),
      ladders: result.version.ladders,
      tournaments: result.version.tournaments,
      submittedAt: result.version.submittedAt,
      ownerDiscordIds,
    },
    true
  );
}

// Reconciles undelivered diagnostic-test (staged/failed) and quarantine DMs on the 60-second
// background cycle. Quarantined versions with zero linked Discord owners (e.g. CLI `pkmn
// quarantine` on a project whose developer hasn't linked Discord yet) still alert `config.staff`
// once per process while leaving `notified = 0` in SQLite so the owner receives their DM if they
// link Discord later.
export async function syncSubmissionDms(
  db: db.Database,
  token: string,
  config: Config,
  state = new Map<string, string | undefined>(),
  errors?: unknown[]
): Promise<number> {
  const ctx: DmContext = {db, token, config, state, errors};
  let deliveredVersions = 0;
  for (const row of db.getPendingVersionDms()) {
    if (row.ownerDiscordIds.length === 0 && row.smokeStatus !== 'quarantined') continue;
    const sent = await dispatchVersionDm(
      ctx,
      row,
      row.smokeStatus === 'quarantined'
    );
    if (sent) deliveredVersions++;
  }
  return deliveredVersions;
}

async function dispatchEligibilityDm(
  db: db.Database,
  token: string,
  state: Map<string, string | undefined>,
  item: db.PendingEligibilityDmRow,
  now: number,
  errors?: unknown[]
): Promise<boolean> {
  const targetKey = item.ladders.map(l => `${l.ladderId}:${l.afterVersionId}`).join(',');
  const blockedKey = `eligibility-dm-blocked:${item.agentId}`;
  const blockedSig = `${targetKey}:${item.ownerDiscordIds.join(',')}`;
  if (state.get(blockedKey) === blockedSig) return false;

  const message = formatEligibilityDm({
    agentName: item.agentName,
    ladderLabels: item.ladders.map(l => l.ladderName),
    hasPriorVersion: item.ladders.some(l => l.afterVersionId > 0),
  });

  const notifiedOwners = new Set<string>();
  let blockedCount = 0;
  let errorCount = 0;
  for (const ownerId of item.ownerDiscordIds) {
    try {
      const outcome = await sendDirectMessage(token, ownerId, message, state);
      if (outcome === 'sent') {
        notifiedOwners.add(ownerId);
      } else {
        blockedCount++;
      }
    } catch (err) {
      errorCount++;
      errors?.push(err);
      console.error(
        `Error sending eligibility DM to ${ownerId} for agent ${item.agentSlug}:`,
        err
      );
    }
  }

  if (notifiedOwners.size > 0) {
    db.markEligibilityNotified(item.agentId, item.ladders, now);
    state.delete(blockedKey);
    return true;
  }
  if (blockedCount === item.ownerDiscordIds.length && errorCount === 0) {
    // Avoid hammering Discord every 60s when all linked owners have DMs disabled; value encodes
    // target ladders/versions and ownerDiscordIds so new unlocks or co-owners still retry.
    state.set(blockedKey, blockedSig);
  }
  return false;
}

// Notifies linked Discord owners on the 60-second background cycle when an agent becomes eligible
// to submit to one or more open ladders (after 14-day cooldown + provisional clearing, staff
// cooldown refunds, newly granted ladder slots, or newly opened/rotated ladders in a qualified
// slot).
export async function syncEligibilityDms(
  db: db.Database,
  token: string,
  state = new Map<string, string | undefined>(),
  now = Math.floor(Date.now() / 1000),
  errors?: unknown[]
): Promise<number> {
  let deliveredAgents = 0;
  for (const row of db.getPendingEligibilityDms(now)) {
    const sent = await dispatchEligibilityDm(db, token, state, row, now, errors);
    if (sent) deliveredAgents++;
  }
  return deliveredAgents;
}

export async function syncCommands(
  token: string,
  guild: string,
  state?: Map<string, string | undefined>
): Promise<Application> {
  const key = JSON.stringify(COMMANDS);
  const cachedApp = state?.get('app');
  const app = cachedApp
    ? JSON.parse(cachedApp) as Application
    : await discordRequest(token, '/oauth2/applications/@me') as Application;
  state?.set('app', JSON.stringify({id: app.id, verify_key: app.verify_key}));

  if (state?.get('commands') === key) return app;

  const current = await discordRequest(
    token,
    `/applications/${app.id}/guilds/${guild}/commands`
  ) as Command[];

  const normalize = (cmds: Command[]) =>
    cmds
      .map(c => ({
        type: c.type ?? 1,
        name: c.name,
        description: c.description ?? '',
        options: (c.options ?? []).map(o => ({
          type: o.type,
          name: o.name,
          description: o.description,
          required: Boolean(o.required),
          autocomplete: Boolean(o.autocomplete),
        })),
      }))
      .sort((a, b) => a.type - b.type || a.name.localeCompare(b.name));

  if (JSON.stringify(normalize(current)) !== JSON.stringify(normalize(COMMANDS))) {
    await discordRequest(
      token,
      `/applications/${app.id}/guilds/${guild}/commands`,
      {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(COMMANDS),
      }
    );
  }

  state?.set('commands', key);
  return app;
}

export function syncGuildMembers(
  db: db.Database,
  members: GuildMember[],
  now = Math.floor(Date.now() / 1000)
) {
  db.syncDiscordMembers(
    members.map(m => ({id: m.user.id, username: m.user.username})),
    now
  );
}

export interface Options {
  db: db.Database;
  token?: string;
  vgcToken?: string;
  verifyKey?: string;
  getArenaLastContactAt?: () => number | undefined;
  getLiveMatch?: () => LiveMatchSnapshot | undefined;
  getLiveTournamentGames?: () => LiveTournamentGameSnapshot[];
}

export interface Handle {
  stop: () => void;
  getAgentDiscordMembers: () => ReadonlyMap<number, AgentDiscordMember[]>;
  notifySubmissionStatus: (result: db.ApplySubmissionStatusResult) => Promise<boolean>;
  notifyWatchdogTimeout: (alert: WatchdogAlert) => Promise<number>;
  notifyStaffAlert: (alert: StaffAlert) => Promise<number>;
  resolveStaffAlert: (alert: {key: string; message?: string}) => Promise<number>;
  notifyLiveMatch: (match: LiveMatchSnapshot) => Promise<number>;
  notifyLiveTournamentGame: (game: LiveTournamentGameSnapshot) => Promise<number>;
  syncTournamentEvents: () => Promise<number>;
}

export interface SyncOnceOptions {
  state?: Map<string, string | undefined>;
  onVerifyKey?: (key: string) => void;
  onCommandsSynced?: () => void;
  onAgentDiscordMembers?: (membersByAgent: Map<number, AgentDiscordMember[]>) => void;
  runTournamentEvents?: (fn: () => Promise<number>) => Promise<number>;
  config?: Config;
}

export async function syncOnce(
  db: db.Database,
  token: string,
  vgcToken = '',
  opts: SyncOnceOptions = {}
) {
  const {
    state = new Map<string, string | undefined>(),
    onVerifyKey,
    onCommandsSynced,
    onAgentDiscordMembers,
    runTournamentEvents,
  } = opts;
  const config = opts.config ?? loadConfig();

  try {
    const app = await syncCommands(token, config.guild, state);
    onVerifyKey?.(app.verify_key);
  } catch (err) {
    if (util.isConnectivityError(err)) {
      console.warn('Discord API unreachable; skipping sync cycle.');
      return;
    }
    console.error('Error syncing commands:', err);
  } finally {
    onCommandsSynced?.();
  }

  let members: GuildMember[] | undefined;
  let membersFetchFailed = false;
  try {
    members = await fetchGuildMembers(token, config.guild);
    syncGuildMembers(db, members);
  } catch (err) {
    membersFetchFailed = true;
    if (util.isConnectivityError(err)) {
      console.warn('Discord API unreachable; skipping sync cycle.');
      return;
    }
    console.error('Error fetching guild members:', err);
  }

  let roles: GuildRole[] | undefined;
  let rolesFetchFailed = false;
  if (!membersFetchFailed || vgcToken || config.channel) {
    try {
      roles = await fetchGuildRoles(token, config.guild);
    } catch (err) {
      rolesFetchFailed = true;
      if (util.isConnectivityError(err)) {
        console.warn('Discord API unreachable; skipping remainder of sync cycle.');
        return;
      }
      console.error('Error fetching guild roles:', err);
    }
  }

  if (members && roles) {
    try {
      onAgentDiscordMembers?.(matchAgentDiscordMembers(db, members, roles));
    } catch (err) {
      console.error('Error matching agent Discord role members:', err);
    }
  }

  if (vgcToken) {
    const taskErrors: unknown[] = [];
    try {
      await syncRoles(token, vgcToken, config, state, {members, roles}, taskErrors);
      if (taskErrors.length > 0) {
        await trackSyncTaskFailure(token, config, state, 'Partner role sync', taskErrors[0]);
      } else {
        await clearSyncTaskFailure(token, config, state, 'Partner role sync');
      }
    } catch (err) {
      console.error('Error syncing partner roles:', err);
      await trackSyncTaskFailure(token, config, state, 'Partner role sync', err);
    }
  }

  if (!membersFetchFailed && !rolesFetchFailed) {
    const taskErrors: unknown[] = [];
    try {
      members = await syncArenaRoles(db, token, config, state, members, roles, taskErrors);
      if (taskErrors.length > 0) {
        await trackSyncTaskFailure(token, config, state, 'Arena role sync', taskErrors[0]);
      } else {
        await clearSyncTaskFailure(token, config, state, 'Arena role sync');
      }
    } catch (err) {
      console.error('Error syncing Arena roles:', err);
      await trackSyncTaskFailure(token, config, state, 'Arena role sync', err);
    }
  }

  {
    const taskErrors: unknown[] = [];
    try {
      await syncSubmissionDms(db, token, config, state, taskErrors);
      if (taskErrors.length > 0) {
        await trackSyncTaskFailure(token, config, state, 'Submission DM sync', taskErrors[0]);
      } else {
        await clearSyncTaskFailure(token, config, state, 'Submission DM sync');
      }
    } catch (err) {
      console.error('Error syncing submission DMs:', err);
      await trackSyncTaskFailure(token, config, state, 'Submission DM sync', err);
    }
  }

  {
    const taskErrors: unknown[] = [];
    try {
      await syncEligibilityDms(db, token, state, undefined, taskErrors);
      if (taskErrors.length > 0) {
        await trackSyncTaskFailure(token, config, state, 'Eligibility DM sync', taskErrors[0]);
      } else {
        await clearSyncTaskFailure(token, config, state, 'Eligibility DM sync');
      }
    } catch (err) {
      console.error('Error syncing eligibility DMs:', err);
      await trackSyncTaskFailure(token, config, state, 'Eligibility DM sync', err);
    }
  }

  try {
    const syncEvents = () => syncTournamentEvents(db, token, config, state);
    await (runTournamentEvents ? runTournamentEvents(syncEvents) : syncEvents());
    await clearSyncTaskFailure(token, config, state, 'Tournament event sync');
  } catch (err) {
    console.error('Error syncing tournament events:', err);
    await trackSyncTaskFailure(token, config, state, 'Tournament event sync', err);
  }

  try {
    db.pruneExpiredDiscordWatches();
  } catch (err) {
    console.error('Error pruning expired Discord watches:', err);
  }

  if (config.channel) {
    if (config.pins) {
      try {
        await syncPins(token, config.channel, config.pins, state);
      } catch (err) {
        console.error('Error syncing pins:', err);
      }
    }

    let channels: GuildChannel[] | undefined;
    try {
      channels = await fetchGuildChannels(token, config.guild);
    } catch (err) {
      console.error('Error fetching guild channels:', err);
    }

    try {
      await syncMessages(token, config.channel, undefined, {members, channels, roles});
      await clearSyncTaskFailure(token, config, state, 'Discord chat archive sync');
    } catch (err) {
      console.error('Error syncing messages:', err);
      await trackSyncTaskFailure(token, config, state, 'Discord chat archive sync', err);
    }
  }
}

export function register(app: polka.Polka, options: Options): Handle {
  // Only synchronize live Discord roles, pins, chat logs, and DMs in production (or when tests pass
  // `options.token`) so local `npm start` never mutates the production guild.
  const syncEnabled = options.token !== undefined || process.env.NODE_ENV === 'production';
  const token = syncEnabled ? (options.token ?? process.env.DISCORD_BOT_TOKEN) : '';
  const vgcToken = options.vgcToken ?? process.env.VGC_BOT_TOKEN ?? '';
  const state = new Map<string, string | undefined>();
  let verifyKey = options.verifyKey;
  let glossary: Record<string, string> = {};
  try {
    glossary = loadGlossary();
  } catch (err) {
    console.error('Error loading glossary:', err);
  }
  let faq: Record<string, FaqEntry> = {};
  const currentFaq = (): Record<string, FaqEntry> => {
    try {
      faq = loadConfig().faq ?? {};
    } catch (err) {
      console.error('Error loading Discord FAQ config:', err);
    }
    return faq;
  };
  currentFaq();
  const startedAtSeconds = Math.floor(Date.now() / 1000);
  let agentDiscordMembers: ReadonlyMap<number, AgentDiscordMember[]> = new Map();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let verifyKeyReady = Promise.resolve();

  let tournamentEventQueue: Promise<unknown> = Promise.resolve();
  const enqueueTournamentEventSync = (fn: () => Promise<number>): Promise<number> => {
    const next = tournamentEventQueue.then(fn, fn);
    tournamentEventQueue = next.catch(() => 0);
    return next;
  };

  const scheduleNext = () => {
    if (stopped || !token) return;
    timer = setTimeout(() => {
      if (stopped) return;
      try {
        glossary = loadGlossary();
      } catch (err) {
        console.error('Error reloading glossary:', err);
      }
      syncOnce(options.db, token, vgcToken, {
        state,
        onVerifyKey: k => {
          verifyKey = k;
        },
        onAgentDiscordMembers: matched => {
          agentDiscordMembers = matched;
        },
        runTournamentEvents: enqueueTournamentEventSync,
      })
        .catch(err => {
          console.error('Error in Discord sync cycle:', err);
        })
        .then(async () => {
          if (stopped || process.env.NODE_ENV !== 'production') return;
          await checkSystemHealth(token, loadConfig(), {
            state,
            startedAtSeconds,
            getArenaLastContactAt: options.getArenaLastContactAt,
            hasActiveLadder: () => options.db.getPlayableLadders().length > 0,
          });
        })
        .catch(err => {
          console.error('Error in system health check:', err);
        })
        .finally(scheduleNext);
    }, CYCLE_MILLIS);
    timer.unref();
  };

  if (token) {
    let resolveVerifyKey!: () => void;
    verifyKeyReady = new Promise<void>(resolve => {
      resolveVerifyKey = resolve;
    });
    syncOnce(options.db, token, vgcToken, {
      state,
      onVerifyKey: k => {
        verifyKey = k;
        resolveVerifyKey();
      },
      onCommandsSynced: () => {
        resolveVerifyKey();
      },
      onAgentDiscordMembers: matched => {
        agentDiscordMembers = matched;
      },
      runTournamentEvents: enqueueTournamentEventSync,
    })
      .catch(err => {
        console.error('Error in initial Discord sync:', err);
      })
      .finally(() => {
        resolveVerifyKey();
        scheduleNext();
      });
  }

  let watchDmQueue: Promise<unknown> = Promise.resolve();
  const enqueueWatchDm = (fn: (deadlineMillis: number) => Promise<number>): Promise<number> => {
    const deadlineMillis = Date.now() + WATCH_DM_MAX_AGE_MILLIS;
    const next = watchDmQueue.then(() => fn(deadlineMillis), () => fn(deadlineMillis));
    watchDmQueue = next.catch(() => 0);
    return next;
  };

  const faqReplyGuard = new FaqReplyGuard();

  app.post('/discord/interactions', async (req, res) => {
    let rawBody: Buffer;
    try {
      rawBody = await util.readBodyBuffer(req, MAX_INTERACTION_BYTES);
    } catch (err: unknown) {
      const status = (err as {status?: number})?.status === 413 ? 413 : 500;
      if (status === 500) console.error('Error reading interaction request:', err);
      res.writeHead(status);
      res.end();
      return;
    }
    try {
      if (!verifyKey) await verifyKeyReady;
      const result = handleInteraction(rawBody, req.headers, verifyKey, glossary, {
        db: options.db,
        faq: currentFaq(),
        canReply: Boolean(token),
        faqReplyGuard,
        getLiveMatch: options.getLiveMatch,
        getLiveTournamentGames: options.getLiveTournamentGames,
      });
      res.writeHead(result.status, result.headers);
      res.end(result.body);
      if (result.pendingFaqReply && token) {
        void completeFaqReply(token, result.pendingFaqReply).catch(err => {
          console.error('Error completing FAQ reply:', err);
        });
      }
    } catch (err) {
      console.error('Error handling interaction:', err);
      res.writeHead(500);
      res.end();
    }
  });

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    getAgentDiscordMembers: () => agentDiscordMembers,
    notifySubmissionStatus: async result => {
      if (stopped || !token) return false;
      return notifySubmissionStatus(options.db, token, loadConfig(), result, state);
    },
    notifyWatchdogTimeout: async alert => {
      if (stopped || !token) return 0;
      return notifyWatchdogAlert(token, loadConfig(), alert, state);
    },
    notifyStaffAlert: async alert => {
      if (stopped || !token) return 0;
      return notifyStaffAlert(token, loadConfig(), alert, state);
    },
    resolveStaffAlert: async alert => {
      if (stopped || !token) return 0;
      return resolveStaffAlert(token, loadConfig(), alert, state);
    },
    notifyLiveMatch: async match => {
      if (stopped || !token) return 0;
      return enqueueWatchDm(
        deadlineMillis => notifyLiveMatch(options.db, token, match, state, deadlineMillis)
      );
    },
    notifyLiveTournamentGame: async game => {
      if (stopped || !token) return 0;
      return enqueueWatchDm(
        deadlineMillis => notifyLiveTournamentGame(options.db, token, game, state, deadlineMillis)
      );
    },
    syncTournamentEvents: async () => {
      if (stopped || !token) return 0;
      return enqueueTournamentEventSync(
        () => syncTournamentEvents(options.db, token, loadConfig(), state)
      );
    },
  };
}

if (require.main === module) {
  const token = process.env.DISCORD_BOT_TOKEN;
  const vgcToken = process.env.VGC_BOT_TOKEN ?? '';
  if (!token) {
    console.error('Missing DISCORD_BOT_TOKEN environment variable');
    process.exit(1);
  }
  const db = new Database();
  db.syncLadders();
  syncOnce(db, token, vgcToken)
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => {
      db.close();
    });
}
