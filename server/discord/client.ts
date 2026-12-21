import * as fs from 'fs';

import * as yaml from 'yaml';

import type * as db from '../../db';
import * as util from '../../static/util';
import type {WatchdogAlert} from '../arena';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_MAX_MESSAGE_LEN = 2000;
export const MAX_DISCORD_RETRIES = 3;
export const MAX_RETRY_AFTER_SECONDS = 30;
export const SITES = ['vgc.bot', 'pkmn.bot'];
export const AGENT_ROLE_PREFIX = '🤖';
export const WATCH_DM_MAX_AGE_MILLIS = 120_000;

export interface GuildCache {
  members?: GuildMember[];
  channels?: GuildChannel[];
  roles?: GuildRole[];
}

export function appendCodeBlockWithinLimit(header: string, rawLog?: string): string {
  const trimmed = rawLog?.trim();
  if (!trimmed) return header.slice(0, DISCORD_MAX_MESSAGE_LEN);
  const safeLog = trimmed.replace(/```/g, "'''");
  const prefix = '\n```text\n';
  const suffix = '\n```';
  const truncNote = '\n… (truncated)';
  const budget = DISCORD_MAX_MESSAGE_LEN - header.length - prefix.length - suffix.length;
  if (budget <= 0) return header.slice(0, DISCORD_MAX_MESSAGE_LEN);
  if (safeLog.length <= budget) {
    return `${header}${prefix}${safeLog}${suffix}`;
  }
  const sliceBudget = Math.max(0, budget - truncNote.length);
  if (sliceBudget === 0) return header.slice(0, DISCORD_MAX_MESSAGE_LEN);
  return `${header}${prefix}${safeLog.slice(0, sliceBudget)}${truncNote}${suffix}`;
}

export const COMMANDS: Command[] = [
  {
    type: 1,
    name: 'define',
    description: 'Look up a competitive Pokémon AI glossary term',
    options: [
      {
        type: 3,
        name: 'term',
        description: 'Glossary term to define',
        required: true,
        autocomplete: true,
      },
    ],
  },
  {
    type: 1,
    name: 'faq',
    description: 'Look up a frequently asked question',
    options: [
      {
        type: 3,
        name: 'topic',
        description: 'FAQ topic to look up (omit to browse privately)',
        required: false,
        autocomplete: true,
      },
      {
        type: 3,
        name: 'reply',
        description: 'Message link or ID to reply to publicly',
        required: false,
      },
      {
        type: 5,
        name: 'public',
        description: 'Post the FAQ publicly to the channel',
        required: false,
      },
    ],
  },
  {
    type: 3,
    name: 'Reply with FAQ',
  },
  {
    type: 1,
    name: 'watch',
    description: 'Get a one-shot DM when an agent or matchup goes live',
    options: [
      {
        type: 3,
        name: 'agent',
        description: 'Agent to watch (omit to list your active watches)',
        required: false,
        autocomplete: true,
      },
      {
        type: 3,
        name: 'opponent',
        description: 'Optional opponent for a specific matchup',
        required: false,
        autocomplete: true,
      },
      {
        type: 3,
        name: 'event',
        description: 'Optional ladder or tournament filter',
        required: false,
        autocomplete: true,
      },
    ],
  },
];

export type FaqEntry = string | {answer: string; aliases?: string[]};

export interface Config {
  guild: string;
  channel?: string;
  competitor?: string;
  staff?: string[];
  pins?: string[];
  ladders: {[ladder: string]: string};
  faq?: Record<string, FaqEntry>;
}

export interface Leader {
  ladder: string;
  agent?: {id: string; name: string};
  owner?: {name: string; discordId?: string};
}

// A Discord guild member snowflake ID, an agent role ID, or a username/display name to resolve.
export type Owner = {id: string} | {role: string} | {name: string};

// Discord REST API v10 wire payloads below retain Discord's native snake_case keys (and user.bot).
export interface User {
  id: string;
  username: string;
  global_name?: string;
  bot?: boolean;
}

export interface GuildMember {
  user: User;
  nick?: string;
  roles: string[];
}

export interface GuildChannel {
  id: string;
  name: string;
}

export interface GuildRole {
  id: string;
  name: string;
  tags?: {bot_id?: string};
}

export interface GuildScheduledEvent {
  id: string;
  guild_id: string;
  name: string;
  description?: string | null;
  scheduled_start_time: string;
  scheduled_end_time?: string | null;
  privacy_level: number;
  status: 1 | 2 | 3 | 4;
  entity_type: 1 | 2 | 3;
  entity_metadata?: {location?: string} | null;
}

export interface Embed {
  type?: string;
  title?: string;
  description?: string;
  url?: string;
  fields?: Array<{name: string; value: string}>;
}

export interface Poll {
  question: {text?: string};
  answers: Array<{
    answer_id: number;
    poll_media: {text?: string; emoji?: {name?: string}};
  }>;
  results?: {
    answer_counts: Array<{id: number; count: number}>;
  };
}

export interface MessageBody {
  content?: string;
  mentions?: User[];
  attachments?: Array<{url: string}>;
  embeds?: Embed[];
  sticker_items?: Array<{name: string}>;
  poll?: Poll;
}

export interface Message extends MessageBody {
  id: string;
  type?: number;
  timestamp: string;
  edited_timestamp?: string;
  content: string;
  author: User;
  referenced_message?: Message;
  message_snapshots?: Array<{message: MessageBody}>;
}

export interface Application {
  id: string;
  verify_key: string;
}

export interface CommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  autocomplete?: boolean;
}

export interface Command {
  id?: string;
  type: number;
  name: string;
  description?: string;
  options?: CommandOption[];
}

export interface ButtonComponent {
  type: 2;
  style: 1 | 2 | 3 | 4 | 5;
  label: string;
  custom_id?: string;
  url?: string;
  disabled?: boolean;
}

export interface StringSelectOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface StringSelectComponent {
  type: 3;
  custom_id: string;
  options: StringSelectOption[];
  placeholder?: string;
}

export interface ActionRowComponent<
  T extends ButtonComponent | StringSelectComponent = ButtonComponent
> {
  type: 1;
  components: T[];
}

export interface Interaction {
  type: number;
  application_id?: string;
  token?: string;
  guild_id?: string;
  channel_id?: string;
  channel?: {id?: string; type?: number};
  message?: {id?: string};
  member?: {user?: User; permissions?: string; joined_at?: string};
  user?: User;
  data?: {
    type?: number;
    name?: string;
    target_id?: string;
    custom_id?: string;
    component_type?: number;
    values?: string[];
    options?: Array<{
      name: string;
      type?: number;
      value?: string | boolean;
      focused?: boolean;
    }>;
  };
}

export interface PendingFaqReply {
  channelId: string;
  messageId?: string;
  topic: string;
  content: string;
  applicationId: string;
  interactionToken: string;
  userId?: string;
}

export interface InteractionResult {
  status: number;
  headers: Record<string, string>;
  body?: string;
  pendingFaqReply?: PendingFaqReply;
}

export interface LiveMatchSnapshot {
  matchId: string;
  ladderId: string;
  format: string;
  p1: {slug: string; name: string; version: string};
  p2: {slug: string; name: string; version: string};
}

export interface LiveTournamentGameSnapshot {
  tournamentId: string;
  tournamentName?: string;
  table: number;
  label?: string;
  gameId?: string;
  stage?: db.TournamentGameStage;
  p1: {slug: string; name: string; version?: string};
  p2: {slug: string; name: string; version?: string};
}

interface RawPartnerLeader {
  ladder: string;
  agent?: {id: string; name: string} | null;
  bot?: {id: string; name: string} | null;
  owner?: {name: string; discordId?: string | null} | null;
}

const DISCORD_CONFIG_FILE = util.root('config', 'discord.yml');
const GLOSSARY_FILE = util.root('static', 'glossary.yml');
let cachedConfig: {mtimeMs: number; config: Config} | undefined;

export function loadConfig(): Config {
  const mtimeMs = fs.statSync(DISCORD_CONFIG_FILE).mtimeMs;
  if (cachedConfig?.mtimeMs === mtimeMs) return cachedConfig.config;
  const config = yaml.parse(fs.readFileSync(DISCORD_CONFIG_FILE, 'utf8')) as Config;
  cachedConfig = {mtimeMs, config};
  return config;
}

let cachedGlossary: {mtimeMs: number; glossary: Record<string, string>} | undefined;

export function loadGlossary(): Record<string, string> {
  const mtimeMs = fs.statSync(GLOSSARY_FILE).mtimeMs;
  if (cachedGlossary?.mtimeMs === mtimeMs) return cachedGlossary.glossary;
  const glossary = yaml.parse(fs.readFileSync(GLOSSARY_FILE, 'utf8')) as Record<string, string>;
  cachedGlossary = {mtimeMs, glossary};
  return glossary;
}

export function normalizeAgentRoleId(name: string): string {
  return util.toID(util.slugify(name));
}

function agentRole(
  agent: NonNullable<Leader['agent']>,
  roles?: GuildRole[]
): string | undefined {
  if (!roles) return undefined;
  const id = normalizeAgentRoleId(agent.name);
  if (!id) return undefined;
  const strippedId = normalizeAgentRoleId(agent.name.replace(/[\s_-]+v?\d[\w.-]*$/i, ''));
  let match: {id: string; len: number} | undefined;
  for (const role of roles) {
    if (role.tags?.bot_id || !role.name.startsWith(AGENT_ROLE_PREFIX)) continue;
    const roleAgentId = normalizeAgentRoleId(role.name.slice(AGENT_ROLE_PREFIX.length));
    if (!roleAgentId) continue;
    const isMatch = roleAgentId === id || (Boolean(strippedId) && roleAgentId === strippedId);
    if (isMatch && (!match || roleAgentId.length > match.len)) {
      match = {id: role.id, len: roleAgentId.length};
    }
  }
  return match?.id;
}

export function ownerOf(leader: Leader, roles?: GuildRole[]): Owner | undefined {
  if (leader.owner?.discordId) return {id: leader.owner.discordId};
  const role = leader.agent && agentRole(leader.agent, roles);
  if (role) return {role};
  if (!leader.owner) return undefined;
  return {name: leader.owner.name};
}

export function findMember(members: GuildMember[], owner: Owner): GuildMember | undefined {
  if ('id' in owner) return members.find(m => m.user.id === owner.id);
  if ('role' in owner) return members.find(m => m.roles.includes(owner.role));
  const lower = owner.name.toLowerCase();
  return (
    members.find(m => m.user.id === owner.name) ??
    members.find(m => m.user.username.toLowerCase() === lower) ??
    members.find(m => m.user.global_name?.toLowerCase() === lower) ??
    members.find(m => m.nick?.toLowerCase() === lower)
  );
}

export async function discordRequest(
  token: string,
  endpoint: string,
  init?: RequestInit,
  attempt = 0
): Promise<any> {
  const res = await fetch(`${DISCORD_API}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bot ${token}`,
      ...init?.headers,
    },
    signal: init?.signal ?? AbortSignal.timeout(15_000),
  });
  if (res.status === 429) {
    const body = await res.json().catch(() => ({})) as {retry_after?: number};
    const retryAfterSeconds =
      typeof body.retry_after === 'number' && Number.isFinite(body.retry_after)
        ? body.retry_after
        : 1;
    // Never clamp long retry_after windows down to a shorter sleep — retrying before Discord's
    // bucket resets counts toward the 10k/10m invalid-request ban. Fail fast above 30s instead.
    if (attempt < MAX_DISCORD_RETRIES && retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS) {
      const waitMillis = Math.max(100, Math.ceil(retryAfterSeconds * 1000));
      await new Promise(resolve => setTimeout(resolve, waitMillis));
      return discordRequest(token, endpoint, init, attempt + 1);
    }
    const method = init?.method ?? 'GET';
    throw Object.assign(
      new Error(
        `Discord API ${method} ${endpoint} rate-limited (429, retry_after=${retryAfterSeconds}s)`
      ),
      {status: 429, retryAfterSeconds}
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const method = init?.method ?? 'GET';
    throw Object.assign(
      new Error(`Discord API ${method} ${endpoint} failed (${res.status}): ${text}`),
      {status: res.status}
    );
  }
  if (res.status === 204) return undefined;
  return util.parseJsonResponse(res, 'Discord API');
}

export async function fetchGuildMembers(token: string, guild: string): Promise<GuildMember[]> {
  const all: GuildMember[] = [];
  let after = '0';
  while (true) {
    const page = await discordRequest(
      token,
      `/guilds/${guild}/members?limit=1000&after=${after}`
    ) as GuildMember[];
    all.push(...page.map(m => ({...m, roles: [...m.roles]})));
    if (page.length < 1000) break;
    after = page[page.length - 1].user.id;
  }
  return all;
}

export async function fetchGuildChannels(token: string, guild: string): Promise<GuildChannel[]> {
  return await discordRequest(token, `/guilds/${guild}/channels`) as GuildChannel[];
}

export async function fetchGuildRoles(token: string, guild: string): Promise<GuildRole[]> {
  return await discordRequest(token, `/guilds/${guild}/roles`) as GuildRole[];
}

export async function fetchGuildScheduledEvents(
  token: string,
  guild: string
): Promise<GuildScheduledEvent[]> {
  return await discordRequest(
    token,
    `/guilds/${guild}/scheduled-events`
  ) as GuildScheduledEvent[];
}

// Normalizes partner leader payloads from vgc.bot and pkmn.bot (which serialize external "bot"
// and nullable owner fields) into our internal undefined-based Leader shape at the HTTP boundary.
export async function fetchLeaders(site: string, vgcToken: string): Promise<Leader[]> {
  const res = await fetch(`https://${site}/api/partner/leaders`, {
    headers: {Authorization: `Bearer ${vgcToken}`},
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`${site} API failed (${res.status})`);
  }
  const data = await util.parseJsonResponse<{leaders: RawPartnerLeader[]}>(res, `${site} API`);
  return data.leaders.map(raw => {
    const agent = raw.agent ?? raw.bot ?? undefined;
    const owner = raw.owner
      ? {name: raw.owner.name, discordId: raw.owner.discordId ?? undefined}
      : undefined;
    return {ladder: raw.ladder, agent, owner};
  });
}

export function formatWatchdogDm(alert: WatchdogAlert): string {
  const seenIso = new Date(alert.lastSeenAt * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  const matchNote = alert.lastMatchId ? `, last match \`${alert.lastMatchId}\`` : '';
  return (
    'Arena heartbeat timed out ' +
    `(last seen \`${seenIso} UTC\`${matchNote}). \`/api/live.json\` has been marked stale.`
  );
}

export const STAFF_ALERT_COOLDOWN_SECONDS = 6 * 60 * 60;

export interface StaffAlert {
  key: string;
  message: string;
  detail?: string;
  cooldownSeconds?: number;
}

export function formatStaffAlertDm(alert: Pick<StaffAlert, 'message' | 'detail'>): string {
  return appendCodeBlockWithinLimit(alert.message.trim(), alert.detail);
}

export async function sendDirectMessage(
  token: string,
  recipientId: string,
  content: string,
  state?: Map<string, string | undefined>,
  options?: {suppressEmbeds?: boolean; components?: ActionRowComponent[]}
): Promise<'sent' | 'blocked'> {
  const cacheKey = `dm-channel:${recipientId}`;
  let channelId = state?.get(cacheKey);
  if (!channelId) {
    try {
      const ch = await discordRequest(token, '/users/@me/channels', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({recipient_id: recipientId}),
      }) as {id: string};
      channelId = ch.id;
      state?.set(cacheKey, channelId);
    } catch (err) {
      const status = (err as {status?: number}).status;
      if (status === 400 || status === 403 || status === 404) {
        console.warn(`Cannot open Discord DM channel with ${recipientId}:`, err);
        return 'blocked';
      }
      throw err;
    }
  }

  try {
    const payload: {
      content: string;
      flags?: number;
      components?: ActionRowComponent[];
    } = options?.suppressEmbeds === false
      ? {content}
      : {content, flags: 4};
    if (options?.components?.length) {
      payload.components = options.components;
    }
    await discordRequest(token, `/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    return 'sent';
  } catch (err) {
    const status = (err as {status?: number}).status;
    if (status === 403 || status === 404) {
      state?.delete(cacheKey);
      console.warn(`Cannot send Discord DM to ${recipientId}:`, err);
      return 'blocked';
    }
    throw err;
  }
}

export async function sendStaffDm(
  token: string,
  config: Config,
  content: string,
  state: Map<string, string | undefined>,
  label: string
): Promise<number> {
  if (!config.staff?.length) return 0;
  let sent = 0;
  for (const staffId of new Set(config.staff)) {
    try {
      const outcome = await sendDirectMessage(token, staffId, content, state);
      if (outcome === 'sent') sent++;
    } catch (err) {
      console.error(`Error sending ${label} DM to ${staffId}:`, err);
    }
  }
  return sent;
}

export async function notifyStaffAlert(
  token: string,
  config: Config,
  alert: StaffAlert,
  state = new Map<string, string | undefined>(),
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<number> {
  if (!config.staff?.length) return 0;
  const cooldown = alert.cooldownSeconds ?? STAFF_ALERT_COOLDOWN_SECONDS;
  const stateKey = `staff-alert:${alert.key}`;
  const prev = Number(state.get(stateKey));
  if (cooldown > 0 && Number.isFinite(prev) && nowSeconds - prev < cooldown) {
    return 0;
  }
  const sent = await sendStaffDm(token, config, formatStaffAlertDm(alert), state, 'staff alert');
  if (sent > 0) {
    state.set(stateKey, String(nowSeconds));
  }
  return sent;
}

export async function resolveStaffAlert(
  token: string,
  config: Config,
  alert: {key: string; message?: string},
  state = new Map<string, string | undefined>()
): Promise<number> {
  const stateKey = `staff-alert:${alert.key}`;
  if (!state.has(stateKey)) return 0;
  state.delete(stateKey);
  if (!alert.message || !config.staff?.length) return 0;
  return sendStaffDm(
    token,
    config,
    formatStaffAlertDm({message: alert.message}),
    state,
    'recovery'
  );
}

export async function notifyWatchdogAlert(
  token: string,
  config: Config,
  alert: WatchdogAlert,
  state = new Map<string, string | undefined>()
): Promise<number> {
  return sendStaffDm(token, config, formatWatchdogDm(alert), state, 'heartbeat alert');
}
