import * as fs from 'fs';
import * as path from 'path';

import {inferLadderSlot, parseLaddersYaml} from '../../db';
import type * as db from '../../db';
import * as fmt from '../../static/ui/format';
import * as util from '../../static/util';

import {
  Config,
  DISCORD_MAX_MESSAGE_LEN,
  GuildCache,
  GuildChannel,
  GuildMember,
  GuildRole,
  GuildScheduledEvent,
  Message,
  MessageBody,
  Poll,
  User,
  discordRequest,
  fetchGuildChannels,
  fetchGuildMembers,
  fetchGuildRoles,
  fetchGuildScheduledEvents,
  sendDirectMessage,
} from './client';

const LADDERS_CONFIG_FILE = util.root('config', 'ladders.yml');

export interface ResolvedMention {
  input: string;
  output: string;
  kind: 'member' | 'role' | 'channel' | 'special';
  id?: string;
  label: string;
}

export interface ResolveMentionsResult {
  content: string;
  mentions: ResolvedMention[];
  errors: string[];
}

export interface AnnounceGuild {
  id: string;
  members: GuildMember[];
  roles: GuildRole[];
  channels?: GuildChannel[];
  roleAliases?: Record<string, string>;
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const EMOJI_TOKEN =
  '(?:[0-9#*]\\uFE0F?\\u20E3|[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\p{So}]' +
  '|\\uFE0E|\\uFE0F|\\u200D)';
const LEADING_EMOJI_RE = new RegExp(`^(?:${EMOJI_TOKEN}+\\s*)+`, 'u');
const TRAILING_EMOJI_RE = new RegExp(`(?:\\s*${EMOJI_TOKEN}+)+$`, 'u');

function stripEdgeEmoji(name: string): string | undefined {
  const stripped = name.replace(LEADING_EMOJI_RE, '').replace(TRAILING_EMOJI_RE, '').trim();
  if (!stripped || stripped === name) return undefined;
  return stripped;
}

export function loadRoleAliases(config: Config): Record<string, string> {
  const aliases: Record<string, string> = {};
  if (fs.existsSync(LADDERS_CONFIG_FILE)) {
    const ladders = parseLaddersYaml(fs.readFileSync(LADDERS_CONFIG_FILE, 'utf8'));
    for (const ladder of ladders) {
      if (!ladder.discord) continue;
      const slotName = (ladder.slot ?? inferLadderSlot(ladder.name, ladder.format)).toUpperCase();
      for (const alias of [ladder.name, slotName]) {
        if (ladder.status === 'archived' && aliases[alias]) continue;
        aliases[alias] = ladder.discord;
      }
    }
  }
  if (config.competitor) {
    aliases.Competitor = config.competitor;
  }
  return aliases;
}

function isMentionBoundary(text: string, pos: number): boolean {
  const ch = text[pos];
  if (ch === undefined) return true;
  if (WORD_CHAR_RE.test(ch)) return false;
  if (ch === '_' || ch === '-' || ch === '.' || ch === '/') {
    const after = text[pos + 1];
    return after === undefined || !WORD_CHAR_RE.test(after);
  }
  return true;
}

function formatMemberLabel(member: GuildMember): string {
  const name = member.nick ?? member.user.global_name;
  if (name && name.toLowerCase() !== member.user.username.toLowerCase()) {
    return `${name} (@${member.user.username})`;
  }
  return member.user.username;
}

function findClosingInlineTicks(text: string, start: number, tickLen: number): number {
  let pos = start;
  while (pos < text.length) {
    const idx = text.indexOf('`', pos);
    if (idx === -1) return -1;
    let end = idx;
    while (end < text.length && text[end] === '`') end++;
    if (end - idx === tickLen) return end;
    pos = end;
  }
  return -1;
}

export function resolveMentions(raw: string, guild: AnnounceGuild): ResolveMentionsResult {
  const memberById = new Map(guild.members.map(m => [m.user.id, m]));
  const assignableRoles = guild.roles.filter(r => r.id !== guild.id && r.name !== '@everyone');
  const roleById = new Map(assignableRoles.map(r => [r.id, r]));
  const channelById = new Map((guild.channels ?? []).map(c => [c.id, c]));

  interface Candidate {
    name: string;
    lower: string;
    kind: 'member' | 'role';
    id: string;
    output: string;
    label: string;
    // 0 = exact member/role/config alias, 1 = emoji-stripped role, 2 = normalized role slug/toID.
    tier: 0 | 1 | 2;
  }
  const candidates: Candidate[] = [];
  for (const role of assignableRoles) {
    // Discord auto-creates a managed integration role (`tags.bot_id`) with the same name as each
    // bot in the guild; skip it for plaintext @name matching so @bot resolves to the bot member.
    if (!role.name.trim() || role.tags?.bot_id) continue;
    const seen = new Set<string>();
    const addRoleCandidate = (name: string, tier: 0 | 1 | 2) => {
      const lower = name.toLowerCase();
      if (!lower || seen.has(lower)) return;
      seen.add(lower);
      candidates.push({
        name,
        lower,
        kind: 'role',
        id: role.id,
        output: `<@&${role.id}>`,
        label: role.name,
        tier,
      });
    };
    addRoleCandidate(role.name, 0);
    const stripped = stripEdgeEmoji(role.name);
    if (stripped) addRoleCandidate(stripped, 1);
    const base = stripped ?? role.name;
    const slug = util.slugify(base);
    if (slug) {
      addRoleCandidate(slug, 2);
      const compactId = util.toID(slug);
      if (compactId) addRoleCandidate(compactId, 2);
    }
  }
  for (const [alias, roleId] of Object.entries(guild.roleAliases ?? {})) {
    const role = roleById.get(roleId);
    if (!alias.trim() || !role) continue;
    candidates.push({
      name: alias,
      lower: alias.toLowerCase(),
      kind: 'role',
      id: role.id,
      output: `<@&${role.id}>`,
      label: role.name,
      tier: 0,
    });
  }
  for (const member of guild.members) {
    const label = formatMemberLabel(member);
    const seen = new Set<string>();
    for (const alias of [member.user.username, member.user.global_name, member.nick]) {
      if (!alias?.trim()) continue;
      const lower = alias.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      candidates.push({
        name: alias,
        lower,
        kind: 'member',
        id: member.user.id,
        output: `<@${member.user.id}>`,
        label,
        tier: 0,
      });
    }
  }

  let out = '';
  const mentions: ResolvedMention[] = [];
  const errors: string[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];

    // Skip fenced code blocks and inline code spans (Discord does not parse mentions inside them).
    if (ch === '`') {
      let end = i;
      while (end < raw.length && raw[end] === '`') end++;
      const tickLen = end - i;
      if (tickLen >= 3) {
        const fence = raw.slice(i, end);
        const close = raw.indexOf(fence, end);
        const next = close === -1 ? raw.length : close + tickLen;
        out += raw.slice(i, next);
        i = next;
        continue;
      }
      const closeEnd = findClosingInlineTicks(raw, end, tickLen);
      if (closeEnd !== -1) {
        out += raw.slice(i, closeEnd);
        i = closeEnd;
        continue;
      }
      out += raw.slice(i, end);
      i = end;
      continue;
    }

    // Respect Discord markdown escapes (\@foo, \<@123>).
    if (ch === '\\' && (raw[i + 1] === '@' || raw[i + 1] === '<')) {
      out += raw.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Angle-bracketed URLs, explicit Discord mention tags, custom emojis, and timestamps.
    if (ch === '<') {
      const rest = raw.slice(i);
      const urlMatch = /^<https?:\/\/[^>\s]+>/i.exec(rest);
      if (urlMatch) {
        out += urlMatch[0];
        i += urlMatch[0].length;
        continue;
      }
      const userMatch = /^<@!?(\d+)>/.exec(rest);
      if (userMatch) {
        const [tag, id] = userMatch;
        const member = memberById.get(id);
        if (member) {
          mentions.push({
            input: tag,
            output: tag,
            kind: 'member',
            id,
            label: formatMemberLabel(member),
          });
        } else {
          errors.push(`Unknown user mention "${tag}" (not a member of guild ${guild.id})`);
        }
        out += tag;
        i += tag.length;
        continue;
      }
      const roleMatch = /^<@&(\d+)>/.exec(rest);
      if (roleMatch) {
        const [tag, id] = roleMatch;
        const role = roleById.get(id);
        if (role) {
          mentions.push({input: tag, output: tag, kind: 'role', id, label: role.name});
        } else {
          errors.push(`Unknown role mention "${tag}" (not a role in guild ${guild.id})`);
        }
        out += tag;
        i += tag.length;
        continue;
      }
      const chanMatch = /^<#(\d+)>/.exec(rest);
      if (chanMatch) {
        const [tag, id] = chanMatch;
        const channel = channelById.get(id);
        if (channel) {
          mentions.push({
            input: tag,
            output: tag,
            kind: 'channel',
            id,
            label: `#${channel.name}`,
          });
        } else {
          errors.push(`Unknown channel mention "${tag}" (not a channel in guild ${guild.id})`);
        }
        out += tag;
        i += tag.length;
        continue;
      }
      const otherMatch = /^<(?:a?:\w+:\d+|t:\d+(?::[tTdDfFR])?)>/.exec(rest);
      if (otherMatch) {
        out += otherMatch[0];
        i += otherMatch[0].length;
        continue;
      }
    }

    // Bare URLs (avoid flagging @ inside paths like https://medium.com/@author).
    if (ch === 'h' || ch === 'H') {
      const urlMatch = /^https?:\/\/[^\s<>]+/i.exec(raw.slice(i));
      if (urlMatch) {
        out += urlMatch[0];
        i += urlMatch[0].length;
        continue;
      }
    }

    // Plaintext @mentions: resolve against guild roles and members, validating every candidate.
    if (ch === '@') {
      const prev = i > 0 ? raw[i - 1] : '';
      const prev2 = i > 1 ? raw[i - 2] : '';
      if (/[A-Za-z0-9]/.test(prev) || (prev === '_' && /[A-Za-z0-9]/.test(prev2))) {
        out += '@';
        i++;
        continue;
      }

      const rest = raw.slice(i + 1);
      const specialMatch = /^(everyone|here)/.exec(rest);
      if (specialMatch && isMentionBoundary(raw, i + 1 + specialMatch[1].length)) {
        const tag = `@${specialMatch[1]}`;
        mentions.push({input: tag, output: tag, kind: 'special', label: specialMatch[1]});
        out += tag;
        i += tag.length;
        continue;
      }

      let maxLen = 0;
      const bestByEntity = new Map<string, Candidate & {exactCase: boolean}>();
      for (const candidate of candidates) {
        const len = candidate.name.length;
        if (len < maxLen || i + 1 + len > raw.length) continue;
        if (!isMentionBoundary(raw, i + 1 + len)) continue;
        const slice = raw.slice(i + 1, i + 1 + len);
        if (slice.toLowerCase() !== candidate.lower) continue;
        if (len > maxLen) {
          maxLen = len;
          bestByEntity.clear();
        }
        const key = `${candidate.kind}:${candidate.id}`;
        const exactCase = slice === candidate.name;
        const existing = bestByEntity.get(key);
        const better =
          !existing ||
          candidate.tier < existing.tier ||
          (candidate.tier === existing.tier && exactCase && !existing.exactCase);
        if (better) {
          bestByEntity.set(key, {...candidate, exactCase});
        }
      }

      if (maxLen > 0) {
        const rawTag = raw.slice(i, i + 1 + maxLen);
        let matches = [...bestByEntity.values()];
        if (matches.length > 1) {
          const minTier = Math.min(...matches.map(m => m.tier));
          const bestTier = matches.filter(m => m.tier === minTier);
          if (bestTier.length > 0 && bestTier.length < matches.length) {
            matches = bestTier;
          }
        }
        let winner = matches.length === 1 ? matches[0] : undefined;
        if (!winner) {
          const exact = matches.filter(m => m.exactCase);
          if (exact.length === 1) winner = exact[0];
        }
        if (winner) {
          mentions.push({
            input: rawTag,
            output: winner.output,
            kind: winner.kind,
            id: winner.id,
            label: winner.label,
          });
          out += winner.output;
        } else {
          const desc = matches.map(m => `${m.kind} "${m.label}" (${m.output})`).join(', ');
          errors.push(
            `Ambiguous mention "${rawTag}": matches ${desc} — use an explicit <@id> or <@&id> tag`
          );
          out += rawTag;
        }
        i += 1 + maxLen;
        continue;
      }

      const unknownMatch = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*(?:\/[\p{L}\p{N}_.-]+)*/u.exec(rest);
      if (unknownMatch) {
        const token = unknownMatch[0].replace(/[._-]+$/, '');
        if (token) {
          errors.push(`Unknown mention "@${token}" (no matching guild member or role)`);
          out += `@${token}`;
          i += 1 + token.length;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }

  return {content: out, mentions, errors};
}

export interface AnnounceOptions {
  dryRun?: boolean;
  channel?: string;
  roleAliases?: Record<string, string>;
  state?: Map<string, string | undefined>;
}

export interface AnnounceResult {
  content: string;
  mentions: ResolvedMention[];
  dryRun: boolean;
  channel?: string;
  messageId?: string;
  staffSent?: number;
  staffTotal?: number;
}

export async function announce(
  token: string,
  config: Config,
  rawMessage: string,
  opts: AnnounceOptions = {}
): Promise<AnnounceResult> {
  const trimmed = rawMessage.replace(/\r\n/g, '\n').trim();
  if (!trimmed) {
    throw new Error('Announcement message is empty');
  }

  const dryRun = Boolean(opts.dryRun);
  const channel = opts.channel ?? config.channel;
  const staffIds = [...new Set(config.staff ?? [])];
  if (dryRun && staffIds.length === 0) {
    throw new Error('Cannot dry-run announcement: config/discord.yml has no staff recipients');
  }
  if (!dryRun && !channel) {
    throw new Error('Cannot send announcement: no target channel configured in config/discord.yml');
  }

  const needsChannels = /<#\d+>/.test(trimmed);
  const [members, roles, channels] = await Promise.all([
    fetchGuildMembers(token, config.guild),
    fetchGuildRoles(token, config.guild),
    needsChannels ? fetchGuildChannels(token, config.guild) : Promise.resolve(undefined),
  ]);

  const roleAliases = opts.roleAliases ?? loadRoleAliases(config);
  const resolved = resolveMentions(trimmed, {
    id: config.guild,
    members,
    roles,
    channels,
    roleAliases,
  });
  if (resolved.errors.length > 0) {
    const details = resolved.errors.map(e => `  - ${e}`).join('\n');
    throw new Error(`Invalid mention(s) in announcement:\n${details}`);
  }
  if (resolved.content.length > DISCORD_MAX_MESSAGE_LEN) {
    throw new Error(
      `Announcement exceeds Discord's ${DISCORD_MAX_MESSAGE_LEN}-character limit ` +
      `(${resolved.content.length} chars after resolving mentions)`
    );
  }

  if (dryRun) {
    const state = opts.state ?? new Map<string, string | undefined>();
    let staffSent = 0;
    for (const staffId of staffIds) {
      const outcome = await sendDirectMessage(
        token,
        staffId,
        resolved.content,
        state,
        {suppressEmbeds: false}
      );
      if (outcome === 'sent') staffSent++;
    }
    if (staffSent === 0) {
      throw new Error(`Failed to DM any staff member (0/${staffIds.length} delivered)`);
    }
    return {
      content: resolved.content,
      mentions: resolved.mentions,
      dryRun: true,
      staffSent,
      staffTotal: staffIds.length,
    };
  }

  const created = await discordRequest(
    token,
    `/channels/${channel}/messages`,
    {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({content: resolved.content}),
    }
  ) as Message;
  return {
    content: resolved.content,
    mentions: resolved.mentions,
    dryRun: false,
    channel,
    messageId: created.id,
  };
}

function displayName(user: User, members?: GuildMember[]): string {
  const member = members?.find(m => m.user.id === user.id);
  const rawName = member?.nick ?? member?.user.global_name ?? user.global_name ?? user.username;
  return rawName.replace(/[\r\n]+/g, ' ').trim() || user.username;
}

function resolveText(
  raw: string,
  mentions?: User[],
  members?: GuildMember[],
  channels?: GuildChannel[],
  roles?: GuildRole[]
): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/<@!?(\d+)>/g, (match, id: string) => {
      const user =
        mentions?.find(u => u.id === id) ??
        members?.find(m => m.user.id === id)?.user;
      return user ? `@${displayName(user, members)}` : match;
    })
    .replace(/<#(\d+)>/g, (match, id: string) => {
      const name = channels?.find(c => c.id === id)?.name;
      return name ? `#${name}` : match;
    })
    .replace(/<@&(\d+)>/g, (match, id: string) => {
      const name = roles?.find(r => r.id === id)?.name;
      return name ? `@${name}` : match;
    })
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_, sec: string) => {
      const d = new Date(Number(sec) * 1000);
      return isNaN(d.getTime()) ? _ : `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
    })
    .trim();
}

function formatPoll(poll: Poll): string {
  const q = poll.question.text?.trim() ?? 'Poll';
  const counts = new Map(poll.results?.answer_counts.map(c => [c.id, c.count]));
  const answers = poll.answers.map((a, i) => {
    const emoji = a.poll_media.emoji?.name ? `${a.poll_media.emoji.name} ` : '';
    const label = `${emoji}${a.poll_media.text ?? ''}`.trim();
    const count = counts.get(a.answer_id);
    return `${i + 1}. ${label}${count !== undefined ? ` (${count})` : ''}`;
  });
  return `[Poll: ${q}]${answers.length ? ` ${answers.join(' | ')}` : ''}`;
}

function formatBody(
  body: MessageBody,
  members?: GuildMember[],
  channels?: GuildChannel[],
  roles?: GuildRole[]
): string {
  const text = resolveText(body.content ?? '', body.mentions, members, channels, roles);
  const poll = body.poll ? formatPoll(body.poll) : '';
  const attachments = body.attachments?.map(a => a.url.split('?')[0]) ?? [];
  const embeds: string[] = [];
  for (const embed of body.embeds ?? []) {
    if (text && embed.type !== 'rich') continue;
    const parts: string[] = [];
    if (embed.title) parts.push(resolveText(embed.title, body.mentions, members, channels, roles));
    if (embed.description) {
      parts.push(resolveText(embed.description, body.mentions, members, channels, roles));
    }
    for (const f of embed.fields ?? []) {
      const name = resolveText(f.name, body.mentions, members, channels, roles);
      const val = resolveText(f.value, body.mentions, members, channels, roles);
      parts.push(`${name}: ${val}`);
    }
    if (embed.url && !text.includes(embed.url)) parts.push(embed.url);
    if (parts.length) embeds.push(`[Embed: ${parts.join(' — ')}]`);
  }
  const stickers = body.sticker_items?.map(s => `[Sticker: ${s.name}]`) ?? [];
  return [text, poll, ...attachments, ...embeds, ...stickers].filter(Boolean).join(' ');
}

export function formatMessage(
  message: Message,
  members?: GuildMember[],
  channels?: GuildChannel[],
  roles?: GuildRole[]
): {date: string; line: string} | undefined {
  // 0 = DEFAULT, 19 = REPLY, 20 = CHAT_INPUT_COMMAND, 21 = THREAD_STARTER_MESSAGE
  if (
    message.type !== undefined &&
    message.type !== 0 &&
    message.type !== 19 &&
    message.type !== 20 &&
    message.type !== 21
  ) {
    return undefined;
  }

  const main = formatBody(message, members, channels, roles);
  const snapshots = (message.message_snapshots ?? [])
    .map(s => formatBody(s.message, members, channels, roles))
    .filter(Boolean)
    .map(s => `[Forwarded] ${s}`);
  const content = [main, ...snapshots].filter(Boolean).join(' ');
  if (!content) return undefined;

  const iso = new Date(message.timestamp).toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19);

  let prefix = '';
  const ref = message.referenced_message;
  if (ref) {
    const refIso = new Date(ref.timestamp).toISOString();
    const refDate = refIso.slice(0, 10);
    const refTime = refIso.slice(11, 19);
    const stamp = refDate === date ? refTime : `${refDate} ${refTime}`;
    prefix = `@${displayName(ref.author, members)}[${stamp}] `;
  } else if (message.type === 19) {
    prefix = '@[deleted] ';
  }

  const safeContent = content.replace(/\n/g, '\n  ');
  return {date, line: `[${time}] ${displayName(message.author, members)}: ${prefix}${safeContent}`};
}

export async function syncMessages(
  token: string,
  channel: string,
  dir = util.root('chat', 'logs'),
  cache: GuildCache = {}
) {
  const {members, channels, roles} = cache;
  fs.mkdirSync(dir, {recursive: true});
  const cursorFile = path.join(dir, '.cursor');
  let after = '0';
  const tailOffsets = new Map<string, number>();
  if (fs.existsSync(cursorFile)) {
    const lines = fs.readFileSync(cursorFile, 'utf8').trim().split('\n');
    after = lines[0]?.trim() || '0';
    for (let i = 1; i < lines.length; i++) {
      const [file, sizeStr] = lines[i].trim().split(' ');
      const size = Number(sizeStr);
      if (file && !isNaN(size)) tailOffsets.set(file, size);
    }
  }

  function restoreTail() {
    for (const [file, size] of tailOffsets) {
      const full = path.join(dir, file);
      if (size === 0) {
        fs.rmSync(full, {force: true});
      } else if (fs.existsSync(full)) {
        fs.truncateSync(full, size);
      }
    }
    tailOffsets.clear();
  }

  function writeSlice(slice: Message[], recordOffsets: boolean) {
    const byDate = new Map<string, string[]>();
    for (let i = slice.length - 1; i >= 0; i--) {
      const formatted = formatMessage(slice[i], members, channels, roles);
      if (!formatted) continue;
      let lines = byDate.get(formatted.date);
      if (!lines) {
        lines = [];
        byDate.set(formatted.date, lines);
      }
      lines.push(formatted.line);
    }

    for (const [date, lines] of byDate) {
      const file = `${date}.txt`;
      const full = path.join(dir, file);
      if (recordOffsets && !tailOffsets.has(file)) {
        tailOffsets.set(file, fs.existsSync(full) ? fs.statSync(full).size : 0);
      }
      fs.appendFileSync(full, `${lines.join('\n')}\n`);
    }
  }

  function saveCursor() {
    const offsetLines = Array.from(tailOffsets.entries()).map(([f, s]) => `${f} ${s}`);
    util.writeFileAtomic(cursorFile, `${[after, ...offsetLines].join('\n')}\n`);
  }

  let page = await discordRequest(
    token,
    `/channels/${channel}/messages?limit=100&after=${after}`
  ) as Message[];
  restoreTail();

  while (page.length === 100) {
    const next = await discordRequest(
      token,
      `/channels/${channel}/messages?limit=100&after=${page[0].id}`
    ) as Message[];
    if (next.length > 0) {
      writeSlice(page, false);
      after = page[0].id;
      saveCursor();
      page = next;
    } else {
      writeSlice(page.slice(50), false);
      after = page[50].id;
      page = page.slice(0, 50);
      break;
    }
  }

  if (page.length > 0) {
    writeSlice(page, true);
  }
  saveCursor();
}

export async function syncPins(
  token: string,
  channel: string,
  pins: string[],
  state?: Map<string, string | undefined>
) {
  const key = JSON.stringify(pins);
  if (state?.has(channel) && state.get(channel) === key) return;

  const data = await discordRequest(
    token,
    `/channels/${channel}/messages/pins`
  ) as {items?: Array<{message: Message}>} | undefined;
  const items = Array.isArray(data?.items) ? data.items : [];
  const current = items.map(i => i.message);
  let ownBotId: string | undefined;
  const cachedApp = state?.get('app');
  if (cachedApp) {
    try {
      ownBotId = (JSON.parse(cachedApp) as {id?: string}).id;
    } catch {}
  }
  const isOwnBotMessage = (m: Message) =>
    Boolean(m.author?.bot && (!ownBotId || m.author.id === ownBotId));

  if (
    current.length === pins.length &&
    current.every((m, i) => isOwnBotMessage(m) && !m.edited_timestamp && m.content === pins[i])
  ) {
    state?.set(channel, key);
    return;
  }

  for (const m of current) {
    await discordRequest(
      token,
      `/channels/${channel}/messages/pins/${m.id}`,
      {method: 'DELETE'}
    );
  }

  const used = new Set<string>();
  const toPin: Message[] = [];
  for (let i = pins.length - 1; i >= 0; i--) {
    const content = pins[i];
    const existing = current.find(
      m => !used.has(m.id) && isOwnBotMessage(m) && !m.edited_timestamp && m.content === content
    );
    if (existing) {
      used.add(existing.id);
      toPin.push(existing);
    } else {
      const created = await discordRequest(
        token,
        `/channels/${channel}/messages`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({content}),
        }
      ) as Message;
      toPin.push(created);
    }
  }

  for (const m of current) {
    if (isOwnBotMessage(m) && !used.has(m.id)) {
      await discordRequest(
        token,
        `/channels/${channel}/messages/${m.id}`,
        {method: 'DELETE'}
      );
    }
  }

  for (const m of toPin) {
    await discordRequest(
      token,
      `/channels/${channel}/messages/pins/${m.id}`,
      {method: 'PUT'}
    );
  }

  if (toPin.length > 0) {
    const recent = await discordRequest(
      token,
      `/channels/${channel}/messages?limit=${Math.min(100, toPin.length * 2 + 10)}`
    ) as Message[];
    if (Array.isArray(recent)) {
      for (const m of recent) {
        if (m.type === 6 && isOwnBotMessage(m)) {
          await discordRequest(
            token,
            `/channels/${channel}/messages/${m.id}`,
            {method: 'DELETE'}
          );
        }
      }
    }
  }

  state?.set(channel, key);
}

const SCHEDULED_EVENT_PRIVACY_GUILD_ONLY = 2;
const SCHEDULED_EVENT_ENTITY_EXTERNAL = 3;
const SCHEDULED_EVENT_STATUS_SCHEDULED = 1;
const SCHEDULED_EVENT_STATUS_ACTIVE = 2;
const SCHEDULED_EVENT_STATUS_COMPLETED = 3;
const SCHEDULED_EVENT_STATUS_CANCELED = 4;
const TOURNAMENT_EVENT_DURATION_SECONDS = 32 * 3600;
const RUNNING_EVENT_EXTEND_THRESHOLD_SECONDS = 3600;
const RUNNING_EVENT_EXTEND_SECONDS = 4 * 3600;
const TOURNAMENT_EVENT_BUCKET_SECONDS = 1800;
const MAX_EVENT_NAME_LEN = 100;
const MAX_EVENT_DESCRIPTION_LEN = 1000;

export function tournamentEventUrl(tournamentId: string): string {
  return `https://pkmn.ai/arena/tournaments/${encodeURIComponent(tournamentId)}/`;
}

export function formatTournamentEventDescription(
  tournament: db.TournamentRow,
  entrants: readonly db.TournamentEntrantView[],
  closesAt: number
): string {
  const url = tournamentEventUrl(tournament.id);
  const fmtTitle = fmt.FORMAT_TITLES[tournament.format] ?? tournament.format;
  const tags: string[] = [];
  if (fmt.hasOpenTeamSheets(tournament.format, tournament.rules)) {
    tags.push('Open Team Sheets');
  }
  if (tournament.bestOf > 1 && !fmtTitle.includes(`(Bo${tournament.bestOf})`)) {
    tags.push(`Best-of-${tournament.bestOf}`);
  }
  if (tournament.team === 'harvested') tags.push('Harvested Teams');
  else if (tournament.team === 'pools') tags.push('Shared Team Pool');
  else if (tournament.team === 'random') tags.push('Random Teams');
  else tags.push('BYOT');

  const entrantCount = entrants.length;
  const entrantLabel = tournament.status === 'scheduled' && tournament.maxEntrants !== undefined
    ? `${entrantCount}/${tournament.maxEntrants} entrants`
    : `${entrantCount} ${entrantCount === 1 ? 'entrant' : 'entrants'}`;
  const structureLabel = tournament.superfinalPoints && tournament.superfinalPoints > 0
    ? `Round-Robin + First-to-${tournament.superfinalPoints} Superfinal`
    : 'Round-Robin';
  let statusLine: string;
  if (tournament.status === 'scheduled') {
    statusLine =
      `Entries close <t:${closesAt}:F> (<t:${closesAt}:R>) · ${entrantLabel} registered`;
  } else if (tournament.status === 'running') {
    statusLine = `Live now · ${entrantLabel} · ${structureLabel}`;
  } else {
    const winner = entrants.find(e => e.finalRank === 1) ?? entrants[0];
    statusLine = winner
      ? `Completed · Winner: ${winner.agentName} (${winner.version}) · ${entrantLabel}`
      : `Completed · ${entrantLabel}`;
  }

  const timer = fmt.timerSettingsForFormat(tournament.format, tournament.rules);
  const clockLabel = fmt.formatTimerLabel(timer);

  const lines = [
    `${fmtTitle} · ${tags.join(' · ')}`,
    statusLine,
    `${fmt.formatShortHardware(tournament.hardware)} · ${clockLabel}`,
    tournament.status === 'scheduled'
      ? `Details & rules: ${url}\nRegister: https://pkmn.ai/account/`
      : `Standings & replays: ${url}`,
  ];
  return lines.join('\n').slice(0, MAX_EVENT_DESCRIPTION_LEN);
}

function parseIsoSeconds(iso?: string | null): number | undefined {
  if (!iso) return undefined;
  const millis = Date.parse(iso);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : undefined;
}

// Reconciles Discord Guild Scheduled Events (`entity_type = 3`, External) with SQLite
// `tournaments`. Events are matched idempotently by canonical `entity_metadata.location` URL so no
// extra DB state is required, non-tournament server events are untouched, and steady-state 60s
// cycles make zero Discord API calls when tournament metadata and entrants are unchanged.
export async function syncTournamentEvents(
  database: db.Database,
  token: string,
  config: Config,
  state?: Map<string, string | undefined>,
  now = Math.floor(Date.now() / 1000)
): Promise<number> {
  const tournaments = database.getTournaments();
  const stateKey = `tournament-events:${config.guild}`;
  if (tournaments.length === 0) {
    state?.set(stateKey, '[]');
    return 0;
  }

  const entries = [...tournaments]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(tournament => {
      const entrants = database.getTournamentEntrants(tournament.id);
      const closesAt = database.getTournamentClosesAt(tournament.startsAt);
      const url = tournamentEventUrl(tournament.id);
      const name = tournament.name.trim().slice(0, MAX_EVENT_NAME_LEN);
      const description = formatTournamentEventDescription(tournament, entrants, closesAt);
      return {tournament, url, name, description};
    });

  const hasRunning = entries.some(e => e.tournament.status === 'running');
  const fingerprint = JSON.stringify({
    bucket: hasRunning ? Math.floor(now / TOURNAMENT_EVENT_BUCKET_SECONDS) : 0,
    events: entries.map(e => ({
      id: e.tournament.id,
      status: e.tournament.status,
      startsAt: e.tournament.startsAt,
      name: e.name,
      description: e.description,
    })),
  });
  if (state?.get(stateKey) === fingerprint) return 0;

  const existingEvents = await fetchGuildScheduledEvents(token, config.guild);
  const existingByUrl = new Map<string, GuildScheduledEvent>();
  for (const ev of existingEvents) {
    if (ev.entity_type !== SCHEDULED_EVENT_ENTITY_EXTERNAL) continue;
    const loc = ev.entity_metadata?.location;
    if (!loc) continue;
    const prev = existingByUrl.get(loc);
    if (!prev || ev.status === SCHEDULED_EVENT_STATUS_ACTIVE) {
      existingByUrl.set(loc, ev);
    }
  }

  let mutations = 0;
  for (const {tournament, url, name, description} of entries) {
    const existing = existingByUrl.get(url);
    const baseEndSeconds = tournament.startsAt + TOURNAMENT_EVENT_DURATION_SECONDS;

    if (!existing) {
      if (tournament.status === 'completed') continue;
      // Discord rejects POST with a past `scheduled_start_time`; clamp forward when creating late.
      const startSeconds = Math.max(tournament.startsAt, now + 60);
      const endSeconds = Math.max(baseEndSeconds, startSeconds + RUNNING_EVENT_EXTEND_SECONDS);
      const created = await discordRequest(
        token,
        `/guilds/${config.guild}/scheduled-events`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            name,
            description,
            scheduled_start_time: new Date(startSeconds * 1000).toISOString(),
            scheduled_end_time: new Date(endSeconds * 1000).toISOString(),
            privacy_level: SCHEDULED_EVENT_PRIVACY_GUILD_ONLY,
            entity_type: SCHEDULED_EVENT_ENTITY_EXTERNAL,
            entity_metadata: {location: url},
          }),
        }
      ) as GuildScheduledEvent;
      mutations++;
      if (tournament.status === 'running' && created?.id) {
        await discordRequest(
          token,
          `/guilds/${config.guild}/scheduled-events/${created.id}`,
          {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({status: SCHEDULED_EVENT_STATUS_ACTIVE}),
          }
        );
        mutations++;
      }
      continue;
    }

    const existingStart = parseIsoSeconds(existing.scheduled_start_time);
    const existingEnd = parseIsoSeconds(existing.scheduled_end_time);
    const patch: Record<string, unknown> = {};

    if (tournament.status === 'scheduled') {
      if (existing.name !== name) patch.name = name;
      if ((existing.description ?? '') !== description) patch.description = description;
      // Discord forbids editing `scheduled_start_time` on ACTIVE events or setting it in the past.
      const targetStart = existing.status === SCHEDULED_EVENT_STATUS_SCHEDULED &&
        tournament.startsAt > now
        ? tournament.startsAt
        : (existingStart ?? Math.max(tournament.startsAt, now + 60));
      if (
        existing.status === SCHEDULED_EVENT_STATUS_SCHEDULED &&
        existingStart !== targetStart
      ) {
        patch.scheduled_start_time = new Date(targetStart * 1000).toISOString();
      }
      const targetEnd = Math.max(baseEndSeconds, targetStart + RUNNING_EVENT_EXTEND_SECONDS);
      if (existingEnd !== targetEnd) {
        patch.scheduled_end_time = new Date(targetEnd * 1000).toISOString();
      }
    } else if (tournament.status === 'running') {
      if (existing.name !== name) patch.name = name;
      if ((existing.description ?? '') !== description) patch.description = description;
      if (existing.status === SCHEDULED_EVENT_STATUS_SCHEDULED) {
        patch.status = SCHEDULED_EVENT_STATUS_ACTIVE;
      }
      const needsExtend =
        existingEnd === undefined ||
        existingEnd < baseEndSeconds ||
        existingEnd - now < RUNNING_EVENT_EXTEND_THRESHOLD_SECONDS;
      if (needsExtend) {
        const targetEnd = Math.max(baseEndSeconds, now + RUNNING_EVENT_EXTEND_SECONDS);
        if (existingEnd !== targetEnd) {
          patch.scheduled_end_time = new Date(targetEnd * 1000).toISOString();
        }
      }
    } else {
      // Completed: ACTIVE -> COMPLETED; a SCHEDULED event that never started must be CANCELED
      // because Discord forbids direct SCHEDULED -> COMPLETED transitions.
      if (existing.status === SCHEDULED_EVENT_STATUS_ACTIVE) {
        if (existing.name !== name) patch.name = name;
        if ((existing.description ?? '') !== description) patch.description = description;
        patch.status = SCHEDULED_EVENT_STATUS_COMPLETED;
      } else if (existing.status === SCHEDULED_EVENT_STATUS_SCHEDULED) {
        patch.status = SCHEDULED_EVENT_STATUS_CANCELED;
      }
    }

    if (Object.keys(patch).length > 0) {
      await discordRequest(
        token,
        `/guilds/${config.guild}/scheduled-events/${existing.id}`,
        {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(patch),
        }
      );
      mutations++;
    }
  }

  state?.set(stateKey, fingerprint);
  return mutations;
}
