import * as crypto from 'crypto';
import * as http from 'http';

import type * as db from '../../db';
import * as util from '../../static/util';
import {isLadderPublic} from '../arena';

import {
  ActionRowComponent,
  ButtonComponent,
  DISCORD_API,
  DISCORD_MAX_MESSAGE_LEN,
  FaqEntry,
  Interaction,
  InteractionResult,
  LiveMatchSnapshot,
  LiveTournamentGameSnapshot,
  MAX_RETRY_AFTER_SECONDS,
  PendingFaqReply,
  StringSelectComponent,
  StringSelectOption,
  WATCH_DM_MAX_AGE_MILLIS,
  discordRequest,
  sendDirectMessage,
} from './client';

export interface InteractionContext {
  db?: db.Database;
  faq?: Record<string, FaqEntry>;
  canReply?: boolean;
  faqReplyGuard?: FaqReplyGuard;
  getLiveMatch?: () => LiveMatchSnapshot | undefined;
  getLiveTournamentGames?: () => LiveTournamentGameSnapshot[];
  nowSeconds?: () => number;
}

// ASN.1 SubjectPublicKeyInfo header wrapping a raw 32-byte Ed25519 public key for node:crypto.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_INTERACTION_SKEW_SECONDS = 300;

export function formatGlossary(raw: string): string {
  const blocks = raw.trim().split(/\n\s*\n/).map(block => {
    if (/^\s*(?:-\s+|\d+\.\s+)/.test(block)) {
      return block
        .trim()
        .split(/\n(?=\s*(?:-\s+|\d+\.\s+))/)
        .map(item => item.trim().replace(/^(-|\d+\.)\s+/, '$1 ').replace(/\s*\n\s*/g, ' '))
        .join('\n');
    }
    return block.trim().replace(/\s*\n\s*/g, ' ');
  });
  let text = blocks.join('\n\n');
  text = text.replace(/\$`([^`]+)`/g, (_, m: string) => {
    const clean = m
      .replace(/\\widetilde\{([^}]+)\}/g, '~$1')
      .replace(/\\mid\b/g, '|')
      .replace(/\\land\b/g, '∧')
      .replace(/\\alpha\b/g, 'α')
      .replace(/\\beta\b/g, 'β')
      .replace(/\\%/g, '%')
      .replace(/\s+/g, ' ')
      .trim();
    return `\`${clean}\``;
  });
  text = text.replace(/\[([^\][]+)\]\{\.(?:dfn|seed)\}/g, '**$1**');
  text = text.replace(
    /\[([^\][]+)\]\(([^)]+)\)(?:\{\.subtle\})?/g,
    (_, label: string, url: string) => {
      const full = url.startsWith('#')
        ? `https://pkmn.ai/glossary/${url}`
        : url.startsWith('/')
          ? `https://pkmn.ai${url}`
          : url;
      return `[${label}](${full})`;
    }
  );
  text = text.replace(/\[((?:[^\][]|\[[^\][]*\]\([^)]+\))+)\]\{\.(?:dfn|seed)\}/g, '**$1**');
  return text.replace(/---/g, '—').replace(/--/g, '–');
}

export function formatGlossaryReply(term: string, raw: string): string {
  const url = `https://pkmn.ai/glossary/#${util.slugify(term)}`;
  const full = `**[${term}](${url})**: ${formatGlossary(raw)}`;
  if (full.length <= DISCORD_MAX_MESSAGE_LEN) return full;
  const suffix = `… ([more](${url}))`;
  const head = full.slice(0, Math.max(0, DISCORD_MAX_MESSAGE_LEN - suffix.length)).trimEnd();
  return `${head}${suffix}`;
}

interface GlossaryIndex {
  keyCount: number;
  sortedTerms: string[];
  aliases: Array<{alias: string; term: string}>;
}

const GLOSSARY_INDEX = Symbol('pkmn.glossaryIndex');

function extractGlossaryAliases(
  glossary: Record<string, string>
): Array<{alias: string; term: string}> {
  const terms = Object.keys(glossary);
  const topIds = new Set(terms.map(util.toID));
  const bySlug = new Map(terms.map(t => [util.slugify(t).toLowerCase(), t]));
  const aliases: Array<{alias: string; term: string}> = [];

  for (const [term, raw] of Object.entries(glossary)) {
    const flat = raw.replace(/\s+/g, ' ');
    for (const m of flat.matchAll(/\[\[([^\][]+)\]\(#([^)]+)\)\]\{\.dfn\}/g)) {
      const alias = m[1].trim();
      const target = bySlug.get(m[2].toLowerCase()) ?? term;
      if (!topIds.has(util.toID(alias))) {
        aliases.push({alias, term: target});
      }
    }
    const stripped = flat.replace(/\[([^\][]+)\]\([^)]+\)(?:\{\.subtle\})?/g, '$1');
    for (const m of stripped.matchAll(/\[([^\][]+)\]\{\.dfn\}/g)) {
      const alias = m[1].trim();
      const aliasId = util.toID(alias);
      if (!topIds.has(aliasId) && !aliases.some(a => util.toID(a.alias) === aliasId)) {
        aliases.push({alias, term});
      }
    }
  }
  return aliases;
}

function getGlossaryIndex(glossary: Record<string, string>): GlossaryIndex {
  const keys = Object.keys(glossary);
  const holder = glossary as Record<PropertyKey, unknown>;
  const cached = holder[GLOSSARY_INDEX] as GlossaryIndex | undefined;
  if (cached?.keyCount === keys.length) return cached;
  const built: GlossaryIndex = {
    keyCount: keys.length,
    sortedTerms: keys
      .slice()
      .sort((a, b) => a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase())),
    aliases: extractGlossaryAliases(glossary),
  };
  Object.defineProperty(glossary, GLOSSARY_INDEX, {
    value: built,
    configurable: true,
  });
  return built;
}

export function lookupGlossary(
  query: string,
  glossary: Record<string, string>
): {term: string; definition: string} | undefined {
  const q = query.trim();
  if (!q) return undefined;
  if (Object.prototype.hasOwnProperty.call(glossary, q)) {
    return {term: q, definition: glossary[q]};
  }
  const terms = Object.keys(glossary);
  const lower = q.toLowerCase();
  const slug = util.slugify(q).toLowerCase();
  const id = util.toID(q);

  const match =
    terms.find(t => t.toLowerCase() === lower) ??
    (slug ? terms.find(t => util.slugify(t).toLowerCase() === slug) : undefined) ??
    (id ? terms.find(t => util.toID(t) === id) : undefined);
  if (match) return {term: match, definition: glossary[match]};

  const {aliases} = getGlossaryIndex(glossary);
  const aliasMatch =
    aliases.find(a => a.alias.toLowerCase() === lower) ??
    (id ? aliases.find(a => util.toID(a.alias) === id) : undefined);
  if (aliasMatch) {
    return {term: aliasMatch.term, definition: glossary[aliasMatch.term]};
  }

  const prefixTerm = terms.find(
    t => t.toLowerCase().startsWith(lower) || Boolean(id && util.toID(t).startsWith(id))
  );
  if (prefixTerm) return {term: prefixTerm, definition: glossary[prefixTerm]};

  const prefixAlias = aliases.find(
    a => a.alias.toLowerCase().startsWith(lower) || Boolean(id && util.toID(a.alias).startsWith(id))
  );
  if (prefixAlias) {
    return {term: prefixAlias.term, definition: glossary[prefixAlias.term]};
  }
  return undefined;
}

export function autocompleteGlossary(
  query: string,
  glossary: Record<string, string>
): Array<{name: string; value: string}> {
  const {sortedTerms: terms, aliases} = getGlossaryIndex(glossary);
  const q = query.trim();
  if (!q) {
    return terms.slice(0, 25).map(t => ({name: t, value: t}));
  }

  const lower = q.toLowerCase();
  const id = util.toID(q);
  const choices: Array<{name: string; value: string}> = [];
  const seen = new Set<string>();

  const add = (name: string, value: string) => {
    if (seen.has(value) || choices.length >= 25) return;
    seen.add(value);
    choices.push({name: name.slice(0, 100), value});
  };

  for (const t of terms) {
    if (t.toLowerCase().startsWith(lower) || (id && util.toID(t).startsWith(id))) {
      add(t, t);
    }
  }
  for (const a of aliases) {
    if (a.alias.toLowerCase().startsWith(lower) || (id && util.toID(a.alias).startsWith(id))) {
      add(`${a.alias} (${a.term})`, a.term);
    }
  }
  for (const t of terms) {
    if (t.toLowerCase().includes(lower) || (id && util.toID(t).includes(id))) {
      add(t, t);
    }
  }
  for (const a of aliases) {
    if (a.alias.toLowerCase().includes(lower) || (id && util.toID(a.alias).includes(id))) {
      add(`${a.alias} (${a.term})`, a.term);
    }
  }
  for (const t of terms) {
    if (glossary[t].toLowerCase().includes(lower)) {
      add(t, t);
    }
  }

  return choices;
}

interface NormalizedFaqEntry {
  topic: string;
  answer: string;
  aliases: string[];
}

function normalizeFaqEntry(topic: string, entry: FaqEntry): NormalizedFaqEntry {
  return typeof entry === 'string'
    ? {topic, answer: entry, aliases: []}
    : {topic, answer: entry.answer, aliases: entry.aliases ?? []};
}

function normalizeFaqEntries(faq: Record<string, FaqEntry>): NormalizedFaqEntry[] {
  return Object.entries(faq)
    .map(([topic, entry]) => normalizeFaqEntry(topic, entry))
    .sort((a, b) => a.topic.toLocaleLowerCase().localeCompare(b.topic.toLocaleLowerCase()));
}

export function formatFaq(raw: string): string {
  const blocks = raw.trim().split(/\n\s*\n/).map(block => {
    const trimmed = block.trim();
    if (trimmed.startsWith('```')) return trimmed;
    if (trimmed.startsWith('>')) {
      return `> ${trimmed.replace(/^>\s?/, '').replace(/\s*\n(?:>\s?)?\s*/g, ' ')}`;
    }
    if (/^\s*(?:[-*]\s+|\d+\.\s+)/.test(block)) {
      return trimmed
        .split(/\n(?=\s*(?:[-*]\s+|\d+\.\s+))/)
        .map(item => item.trim().replace(/^([-*]|\d+\.)\s+/, '$1 ').replace(/\s*\n\s*/g, ' '))
        .join('\n');
    }
    return trimmed.replace(/\s*\n\s*/g, ' ');
  });
  return blocks.join('\n\n');
}

export function formatFaqReply(topic: string, raw: string): string {
  const body = formatFaq(raw);
  const sep = /^(?:(?:[-*]|\d+\.)\s|```|>)/.test(body) ? '\n' : ': ';
  const full = `**${topic}**${sep}${body}`;
  if (full.length <= DISCORD_MAX_MESSAGE_LEN) return full;
  const suffix = '…';
  const head = full.slice(0, Math.max(0, DISCORD_MAX_MESSAGE_LEN - suffix.length)).trimEnd();
  return `${head}${suffix}`;
}

export function lookupFaq(
  query: string,
  faq: Record<string, FaqEntry>
): {topic: string; answer: string} | undefined {
  const q = query.trim();
  if (!q) return undefined;
  if (Object.prototype.hasOwnProperty.call(faq, q)) {
    const {topic, answer} = normalizeFaqEntry(q, faq[q]);
    return {topic, answer};
  }
  const entries = normalizeFaqEntries(faq);
  const lower = q.toLowerCase();
  const slug = util.slugify(q).toLowerCase();
  const id = util.toID(q);

  const match =
    entries.find(e => e.topic.toLowerCase() === lower) ??
    (slug ? entries.find(e => util.slugify(e.topic).toLowerCase() === slug) : undefined) ??
    (id ? entries.find(e => util.toID(e.topic) === id) : undefined);
  if (match) return {topic: match.topic, answer: match.answer};

  const aliasMatch =
    entries.find(e => e.aliases.some(a => a.toLowerCase() === lower)) ??
    (slug
      ? entries.find(e => e.aliases.some(a => util.slugify(a).toLowerCase() === slug))
      : undefined) ??
    (id ? entries.find(e => e.aliases.some(a => util.toID(a) === id)) : undefined);
  if (aliasMatch) return {topic: aliasMatch.topic, answer: aliasMatch.answer};

  const prefixTopic = entries.find(
    e => e.topic.toLowerCase().startsWith(lower) || Boolean(id && util.toID(e.topic).startsWith(id))
  );
  if (prefixTopic) return {topic: prefixTopic.topic, answer: prefixTopic.answer};

  const prefixAlias = entries.find(e => e.aliases.some(
    a => a.toLowerCase().startsWith(lower) || Boolean(id && util.toID(a).startsWith(id))
  ));
  if (prefixAlias) return {topic: prefixAlias.topic, answer: prefixAlias.answer};

  return undefined;
}

export function autocompleteFaq(
  query: string,
  faq: Record<string, FaqEntry>
): Array<{name: string; value: string}> {
  const entries = normalizeFaqEntries(faq);
  const q = query.trim();
  if (!q) {
    return entries.slice(0, 25).map(e => ({name: e.topic.slice(0, 100), value: e.topic}));
  }

  const lower = q.toLowerCase();
  const id = util.toID(q);
  const choices: Array<{name: string; value: string}> = [];
  const seen = new Set<string>();

  const add = (name: string, value: string) => {
    if (seen.has(value) || choices.length >= 25) return;
    seen.add(value);
    choices.push({name: name.slice(0, 100), value});
  };

  for (const e of entries) {
    if (e.topic.toLowerCase().startsWith(lower) || (id && util.toID(e.topic).startsWith(id))) {
      add(e.topic, e.topic);
    }
  }
  for (const e of entries) {
    for (const a of e.aliases) {
      if (a.toLowerCase().startsWith(lower) || (id && util.toID(a).startsWith(id))) {
        add(`${a} (${e.topic})`, e.topic);
      }
    }
  }
  for (const e of entries) {
    if (e.topic.toLowerCase().includes(lower) || (id && util.toID(e.topic).includes(id))) {
      add(e.topic, e.topic);
    }
  }
  for (const e of entries) {
    for (const a of e.aliases) {
      if (a.toLowerCase().includes(lower) || (id && util.toID(a).includes(id))) {
        add(`${a} (${e.topic})`, e.topic);
      }
    }
  }
  for (const e of entries) {
    if (e.answer.toLowerCase().includes(lower)) {
      add(e.topic, e.topic);
    }
  }

  return choices;
}

const WATCH_ARM_PREFIX = 'watch:arm:';
const WATCH_CANCEL_PREFIX = 'watch:cancel:';
const WATCH_CLEAR_ID = 'watch:clear';
const WATCH_ARM_RE = /^watch:arm:(\d+):(\d+):(any|l:[^:\s]+|t:[^:\s]+)$/;
const WATCH_CANCEL_RE = /^watch:cancel:(\d+)$/;

export function formatWatchArmCustomId(watch: {
  agentId: number;
  opponentId?: number;
  ladderId?: string;
  tournamentId?: string;
}): string {
  const scope = watch.ladderId
    ? `l:${watch.ladderId}`
    : watch.tournamentId
      ? `t:${watch.tournamentId}`
      : 'any';
  return `${WATCH_ARM_PREFIX}${watch.agentId}:${watch.opponentId ?? 0}:${scope}`;
}

function parseWatchArmCustomId(customId: string): {
  agentId: number;
  opponentId?: number;
  ladderId?: string;
  tournamentId?: string;
} | undefined {
  const match = WATCH_ARM_RE.exec(customId);
  if (!match) return undefined;
  const agentId = Number(match[1]);
  const rawOpp = Number(match[2]);
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return undefined;
  if (!Number.isSafeInteger(rawOpp) || rawOpp < 0) return undefined;
  const opponentId = rawOpp > 0 ? rawOpp : undefined;
  if (opponentId === agentId) return undefined;
  const scope = match[3];
  if (scope === 'any') return {agentId, opponentId};
  if (scope.startsWith('l:')) return {agentId, opponentId, ladderId: scope.slice(2)};
  if (scope.startsWith('t:')) return {agentId, opponentId, tournamentId: scope.slice(2)};
  return undefined;
}

export function formatWatchLabel(watch: {
  agentName: string;
  opponentName?: string;
  ladderName?: string;
  tournamentName?: string;
}): string {
  const agents = watch.opponentName
    ? `**${watch.agentName}** vs **${watch.opponentName}**`
    : `**${watch.agentName}**`;
  if (watch.ladderName) return `${agents} on **${watch.ladderName}**`;
  if (watch.tournamentName) return `${agents} in **${watch.tournamentName}**`;
  return agents;
}

export function autocompleteWatchAgents(
  query: string,
  database: db.Database,
  exclude?: string
): Array<{name: string; value: string}> {
  const agents = database.listWatchableAgents();
  const exTrimmed = exclude?.trim();
  let excludedAgentId: number | undefined;
  if (exTrimmed) {
    const exLower = exTrimmed.toLowerCase();
    const exId = util.toID(exTrimmed);
    excludedAgentId = (
      agents.find(a => a.slug === exLower) ??
      agents.find(a => a.name.toLowerCase() === exLower) ??
      (exId ? agents.find(a => util.toID(a.name) === exId) : undefined)
    )?.id;
  }
  const q = query.trim();
  const lower = q.toLowerCase();
  const id = util.toID(q);

  const choices: Array<{name: string; value: string}> = [];
  const seen = new Set<string>();
  const add = (a: db.WatchableAgent) => {
    if (excludedAgentId === a.id) return;
    if (seen.has(a.slug) || choices.length >= 25) return;
    seen.add(a.slug);
    const label = a.active ? a.name : `${a.name} (inactive)`;
    choices.push({name: label.slice(0, 100), value: a.slug});
  };

  if (!q) {
    for (const a of agents) add(a);
    return choices;
  }

  for (const a of agents) {
    if (
      a.name.toLowerCase().startsWith(lower) ||
      a.slug.toLowerCase().startsWith(lower) ||
      Boolean(id && util.toID(a.name).startsWith(id))
    ) {
      add(a);
    }
  }
  for (const a of agents) {
    if (
      a.name.toLowerCase().includes(lower) ||
      a.slug.toLowerCase().includes(lower) ||
      Boolean(id && util.toID(a.name).includes(id))
    ) {
      add(a);
    }
  }
  return choices;
}

export function autocompleteWatchEvents(
  query: string,
  database: db.Database
): Array<{name: string; value: string}> {
  const ladders = database.getLadders().filter(l => l.status !== 'archived');
  const tournaments = database.getTournaments().filter(t => t.status !== 'completed');

  interface EventChoice {
    label: string;
    value: string;
    keys: string[];
    priority: number;
  }
  const items: EventChoice[] = [];
  for (const t of tournaments) {
    const badge = t.status === 'running' ? 'live' : 'scheduled';
    items.push({
      label: `${t.name} (${badge})`,
      value: `tournament:${t.id}`,
      keys: [t.name, t.id, t.format, `tournament ${t.id}`, `t#${t.id}`],
      priority: t.status === 'running' ? 0 : 2,
    });
  }
  for (const l of ladders) {
    const suffix = l.status === 'upcoming' ? `${l.format} · upcoming` : l.format;
    items.push({
      label: `${l.name} (${suffix})`,
      value: `ladder:${l.id}`,
      keys: [l.name, l.id, l.slot, l.format],
      priority: l.status === 'active' || l.status === 'settling' ? 1 : 3,
    });
  }
  items.sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label));

  const q = query.trim();
  const lower = q.toLowerCase();
  const id = util.toID(q);
  const choices: Array<{name: string; value: string}> = [];
  const seen = new Set<string>();
  const add = (item: EventChoice) => {
    if (seen.has(item.value) || choices.length >= 25) return;
    seen.add(item.value);
    choices.push({name: item.label.slice(0, 100), value: item.value});
  };

  if (!q) {
    for (const item of items) add(item);
    return choices;
  }
  for (const item of items) {
    if (
      item.keys.some(k => k.toLowerCase().startsWith(lower)) ||
      (Boolean(id) && item.keys.some(k => util.toID(k).startsWith(id)))
    ) {
      add(item);
    }
  }
  for (const item of items) {
    if (
      item.keys.some(k => k.toLowerCase().includes(lower)) ||
      (Boolean(id) && item.keys.some(k => util.toID(k).includes(id)))
    ) {
      add(item);
    }
  }
  return choices;
}

function resolveWatchAgent(database: db.Database, raw: string): db.AgentRow | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bySlug = database.getAgentBySlug(trimmed.toLowerCase());
  if (bySlug && bySlug.status !== 'disabled') return bySlug;

  const lower = trimmed.toLowerCase();
  const targetId = util.toID(trimmed);
  const all = database.getAllAgents().filter(a => a.status !== 'disabled');
  return (
    all.find(a => a.name.toLowerCase() === lower) ??
    (targetId ? all.find(a => util.toID(a.name) === targetId) : undefined)
  );
}

function resolveWatchEvent(
  database: db.Database,
  raw: string
): {ladder?: db.LadderRow; tournament?: db.TournamentRow; error?: string} {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  if (trimmed.startsWith('ladder:')) {
    const id = trimmed.slice('ladder:'.length);
    const ladder = database.getLadder(id);
    if (!ladder) {
      const safe = id.replace(/[`\r\n]+/g, ' ').slice(0, 60);
      return {error: `Unknown ladder: \`${safe}\`.`};
    }
    if (ladder.status === 'archived') {
      return {error: `Ladder **${ladder.name}** is archived and no longer runs live matches.`};
    }
    return {ladder};
  }
  if (trimmed.startsWith('tournament:')) {
    const id = trimmed.slice('tournament:'.length);
    const tournament = database.getTournament(id);
    if (!tournament) {
      const safe = id.replace(/[`\r\n]+/g, ' ').slice(0, 60);
      return {error: `Unknown tournament: \`${safe}\`.`};
    }
    if (tournament.status === 'completed') {
      return {error: `Tournament **${tournament.name}** has already completed.`};
    }
    return {tournament};
  }

  const lower = trimmed.toLowerCase();
  const targetId = util.toID(trimmed);
  const ladders = database.getLadders().filter(l => l.status !== 'archived');
  const matchedLadder =
    ladders.find(l => l.id.toLowerCase() === lower) ??
    ladders.find(l => l.name.toLowerCase() === lower || l.slot.toLowerCase() === lower) ??
    ladders.find(l => l.format.toLowerCase() === lower) ??
    (targetId ? ladders.find(l => util.toID(l.name) === targetId) : undefined);
  if (matchedLadder) return {ladder: matchedLadder};

  const tournaments = database.getTournaments().filter(t => t.status !== 'completed');
  const matchedTournament =
    tournaments.find(t => t.id.toLowerCase() === lower) ??
    tournaments.find(t => t.name.toLowerCase() === lower) ??
    (targetId ? tournaments.find(t => util.toID(t.name) === targetId) : undefined);
  if (matchedTournament) return {tournament: matchedTournament};

  const safe = trimmed.replace(/[`\r\n]+/g, ' ').slice(0, 80);
  return {error: `Unknown or inactive event: \`${safe}\`.`};
}

export function formatLiveMatchWatchDm(
  database: db.Database,
  match: LiveMatchSnapshot
): {content: string; url: string} {
  const ladder = database.getLadder(match.ladderId);
  const ladderLabel = ladder?.name ?? match.ladderId;
  const modeNote = ladder && !isLadderPublic(ladder) ? ' (live telemetry)' : '';
  const url = 'https://pkmn.ai/arena/battles/';
  return {
    url,
    content:
      `**${match.p1.name}** (\`${match.p1.version}\`) vs ` +
      `**${match.p2.name}** (\`${match.p2.version}\`) ` +
      `is live on **${ladderLabel}**${modeNote} — <${url}>`,
  };
}

export function formatLiveTournamentWatchDm(
  database: db.Database,
  game: LiveTournamentGameSnapshot
): {content: string; url: string} {
  const tournament = database.getTournament(game.tournamentId);
  const tourneyName = game.tournamentName ?? tournament?.name ?? `Tournament #${game.tournamentId}`;
  const url =
    `https://pkmn.ai/arena/tournaments/${encodeURIComponent(game.tournamentId)}/` +
    `#table=${game.table}`;
  const p1Ver = game.p1.version ? ` (\`${game.p1.version}\`)` : '';
  const p2Ver = game.p2.version ? ` (\`${game.p2.version}\`)` : '';
  const stagePart = game.stage ? ` (${game.stage})` : '';
  return {
    url,
    content:
      `**${game.p1.name}**${p1Ver} vs **${game.p2.name}**${p2Ver} ` +
      `is live on **Table ${game.table}** of **${tourneyName}**${stagePart} — <${url}>`,
  };
}

function watchSpecificity(w: db.DiscordWatchView): number {
  return (w.opponentId !== undefined ? 2 : 0) + (w.ladderId || w.tournamentId ? 1 : 0);
}

async function dispatchWatchDms(
  token: string,
  consumed: db.DiscordWatchView[],
  message: {content: string; url: string},
  state: Map<string, string | undefined>,
  deadlineMillis = Date.now() + WATCH_DM_MAX_AGE_MILLIS
): Promise<number> {
  if (consumed.length === 0) return 0;
  // Dedupe per recipient so a user watching both sides (or both broad + matchup) receives one DM,
  // preserving their most specific watch on the "Watch next match" re-arm button.
  const bestByUser = new Map<string, db.DiscordWatchView>();
  for (const w of consumed) {
    const prev = bestByUser.get(w.discordId);
    if (!prev || watchSpecificity(w) > watchSpecificity(prev)) {
      bestByUser.set(w.discordId, w);
    }
  }

  let sent = 0;
  for (const [discordId, watch] of bestByUser) {
    if (Date.now() > deadlineMillis) break;
    const components: ActionRowComponent[] = [
      {
        type: 1,
        components: [
          {type: 2, style: 5, label: 'Watch Live', url: message.url},
          {
            type: 2,
            style: 2,
            label: 'Watch next match',
            custom_id: formatWatchArmCustomId(watch),
          },
        ],
      },
    ];
    try {
      const outcome = await sendDirectMessage(token, discordId, message.content, state, {
        components,
      });
      if (outcome === 'sent') sent++;
    } catch (err) {
      console.error(`Error sending live watch DM to ${discordId}:`, err);
      if ((err as {status?: number})?.status === 429) {
        // Stop hammering Discord for the remaining recipients after a persistent 429.
        break;
      }
    }
  }
  return sent;
}

export async function notifyLiveMatch(
  database: db.Database,
  token: string,
  match: LiveMatchSnapshot,
  state = new Map<string, string | undefined>(),
  deadlineMillis?: number
): Promise<number> {
  const p1Agent = database.getAgentBySlug(match.p1.slug);
  const p2Agent = database.getAgentBySlug(match.p2.slug);
  if (!p1Agent || !p2Agent) return 0;
  const consumed = database.consumeMatchingDiscordWatches({
    p1AgentId: p1Agent.id,
    p2AgentId: p2Agent.id,
    ladderId: match.ladderId,
  });
  if (consumed.length === 0) return 0;
  return dispatchWatchDms(
    token,
    consumed,
    formatLiveMatchWatchDm(database, match),
    state,
    deadlineMillis
  );
}

export async function notifyLiveTournamentGame(
  database: db.Database,
  token: string,
  game: LiveTournamentGameSnapshot,
  state = new Map<string, string | undefined>(),
  deadlineMillis?: number
): Promise<number> {
  const p1Agent = database.getAgentBySlug(game.p1.slug);
  const p2Agent = database.getAgentBySlug(game.p2.slug);
  if (!p1Agent || !p2Agent) return 0;
  const consumed = database.consumeMatchingDiscordWatches({
    p1AgentId: p1Agent.id,
    p2AgentId: p2Agent.id,
    tournamentId: game.tournamentId,
  });
  if (consumed.length === 0) return 0;
  return dispatchWatchDms(
    token,
    consumed,
    formatLiveTournamentWatchDm(database, game),
    state,
    deadlineMillis
  );
}

function getInteractionUserId(interaction: Interaction): string | undefined {
  return interaction.member?.user?.id ?? interaction.user?.id;
}

function ephemeralReply(
  content: string,
  components?: Array<ActionRowComponent<ButtonComponent | StringSelectComponent>>
): {status: number; headers: Record<string, string>; body: string} {
  return {
    status: 200,
    headers: {'content-type': 'application/json; charset=utf-8'},
    body: JSON.stringify({
      type: 4,
      data: {
        content,
        flags: 68,
        ...(components?.length ? {components} : {}),
      },
    }),
  };
}

function slugsMatchWatch(
  p1Slug: string,
  p2Slug: string,
  agentSlug: string,
  opponentSlug?: string
): boolean {
  if (!opponentSlug) return p1Slug === agentSlug || p2Slug === agentSlug;
  return (
    (p1Slug === agentSlug && p2Slug === opponentSlug) ||
    (p1Slug === opponentSlug && p2Slug === agentSlug)
  );
}

function findCurrentLiveMatchForWatch(
  database: db.Database,
  ctx: InteractionContext,
  target: {
    agent: db.AgentRow;
    opponent?: db.AgentRow;
    ladder?: db.LadderRow;
    tournament?: db.TournamentRow;
  }
): {content: string; url: string} | undefined {
  if (!target.tournament) {
    const live = ctx.getLiveMatch?.();
    if (
      live &&
      (!target.ladder || live.ladderId === target.ladder.id) &&
      slugsMatchWatch(live.p1.slug, live.p2.slug, target.agent.slug, target.opponent?.slug)
    ) {
      return formatLiveMatchWatchDm(database, live);
    }
  }
  if (!target.ladder) {
    for (const game of ctx.getLiveTournamentGames?.() ?? []) {
      if (target.tournament && game.tournamentId !== target.tournament.id) continue;
      if (slugsMatchWatch(game.p1.slug, game.p2.slug, target.agent.slug, target.opponent?.slug)) {
        return formatLiveTournamentWatchDm(database, game);
      }
    }
  }
  return undefined;
}

function armWatchReply(
  database: db.Database,
  discordId: string,
  input: {
    agentId: number;
    opponentId?: number;
    ladderId?: string;
    tournamentId?: string;
    now?: number;
  }
): {status: number; headers: Record<string, string>; body: string} {
  const res = database.addDiscordWatch({discordId, ...input});
  if (res.status === 'limit') {
    return ephemeralReply(
      `You already have ${res.limit} active watches (maximum). ` +
      'Run `/watch` to view them or clear them below.',
      [
        {
          type: 1,
          components: [{type: 2, style: 4, label: 'Clear all watches', custom_id: WATCH_CLEAR_ID}],
        },
      ]
    );
  }
  const watch = res.watch!;
  const label = formatWatchLabel(watch);
  const cancelRow: ActionRowComponent[] = [
    {
      type: 1,
      components: [
        {type: 2, style: 2, label: 'Cancel watch', custom_id: `${WATCH_CANCEL_PREFIX}${watch.id}`},
      ],
    },
  ];
  if (res.status === 'exists') {
    return ephemeralReply(
      `Already watching ${label} — I'll DM you once when the next match goes live.`,
      cancelRow
    );
  }
  return ephemeralReply(
    `Watching ${label} — I'll DM you once when the next match goes live ` +
    '(make sure DMs from this server are enabled).',
    cancelRow
  );
}

function handleWatchCommand(
  interaction: Interaction,
  ctx: InteractionContext
): {status: number; headers: Record<string, string>; body?: string} {
  const database = ctx.db;
  const userId = getInteractionUserId(interaction);
  if (!database || !userId) {
    return ephemeralReply('Match watches are temporarily unavailable.');
  }

  const agentRaw = getStringOption(interaction, 'agent').trim();
  const opponentRaw = getStringOption(interaction, 'opponent').trim();
  const eventRaw = getStringOption(interaction, 'event').trim();

  if (!agentRaw) {
    if (opponentRaw || eventRaw) {
      return ephemeralReply(
        'Specify an `agent` to watch (or omit all options to list your active watches).'
      );
    }
    const watches = database.listDiscordWatchesForUser(userId);
    if (watches.length === 0) {
      return ephemeralReply(
        'You have no active match watches. Use `/watch agent:<name>` to get a one-shot DM ' +
        'when an agent or matchup goes live.'
      );
    }
    const lines = watches.map((w, idx) => `${idx + 1}. ${formatWatchLabel(w)}`);
    const cancelButtons: ButtonComponent[] = watches.slice(0, 5).map((w, idx) => ({
      type: 2,
      style: 2,
      label: watches.length === 1 ? 'Cancel watch' : `Cancel #${idx + 1}`,
      custom_id: `${WATCH_CANCEL_PREFIX}${w.id}`,
    }));
    const rows: ActionRowComponent[] = [{type: 1, components: cancelButtons}];
    if (watches.length > 1) {
      rows.push({
        type: 1,
        components: [{type: 2, style: 4, label: 'Clear all', custom_id: WATCH_CLEAR_ID}],
      });
    }
    return ephemeralReply(`**Your active match watches:**\n${lines.join('\n')}`, rows);
  }

  const agent = resolveWatchAgent(database, agentRaw);
  if (!agent) {
    const safe = agentRaw.replace(/[`\r\n]+/g, ' ').slice(0, 80);
    return ephemeralReply(`Unknown agent: \`${safe}\`.`);
  }

  let opponent: db.AgentRow | undefined;
  if (opponentRaw) {
    opponent = resolveWatchAgent(database, opponentRaw);
    if (!opponent) {
      const safe = opponentRaw.replace(/[`\r\n]+/g, ' ').slice(0, 80);
      return ephemeralReply(`Unknown opponent: \`${safe}\`.`);
    }
    if (opponent.id === agent.id) {
      return ephemeralReply(
        'Specify a different `opponent`, or omit `opponent` to watch all matches for ' +
        `**${agent.name}**.`
      );
    }
  }

  const eventRes = resolveWatchEvent(database, eventRaw);
  if (eventRes.error) {
    return ephemeralReply(eventRes.error);
  }

  const liveNow = findCurrentLiveMatchForWatch(database, ctx, {
    agent,
    opponent,
    ladder: eventRes.ladder,
    tournament: eventRes.tournament,
  });
  if (liveNow) {
    const canonical = opponent && opponent.id < agent.id
      ? {agentId: opponent.id, opponentId: agent.id}
      : {agentId: agent.id, opponentId: opponent?.id};
    const armId = formatWatchArmCustomId({
      ...canonical,
      ladderId: eventRes.ladder?.id,
      tournamentId: eventRes.tournament?.id,
    });
    return ephemeralReply(liveNow.content, [
      {
        type: 1,
        components: [
          {type: 2, style: 5, label: 'Watch Live', url: liveNow.url},
          {type: 2, style: 2, label: 'Watch next match', custom_id: armId},
        ],
      },
    ]);
  }

  return armWatchReply(database, userId, {
    agentId: agent.id,
    opponentId: opponent?.id,
    ladderId: eventRes.ladder?.id,
    tournamentId: eventRes.tournament?.id,
    now: ctx.nowSeconds?.(),
  });
}

function handleWatchComponent(
  interaction: Interaction,
  ctx: InteractionContext
): {status: number; headers: Record<string, string>; body?: string} {
  const database = ctx.db;
  const userId = getInteractionUserId(interaction);
  const customId = interaction.data?.custom_id ?? '';
  if (!database || !userId) {
    return ephemeralReply('Match watches are temporarily unavailable.');
  }

  if (customId === WATCH_CLEAR_ID) {
    const cleared = database.clearDiscordWatchesForUser(userId);
    if (cleared === 0) {
      return ephemeralReply('You have no active match watches.');
    }
    return ephemeralReply(`Cleared ${cleared} active ${cleared === 1 ? 'watch' : 'watches'}.`);
  }

  const cancelMatch = WATCH_CANCEL_RE.exec(customId);
  if (cancelMatch) {
    const watchId = Number(cancelMatch[1]);
    if (!Number.isSafeInteger(watchId) || watchId <= 0) {
      return ephemeralReply('Invalid watch reference.');
    }
    const deleted = database.deleteDiscordWatchForUser(userId, watchId);
    return ephemeralReply(
      deleted ? 'Watch cancelled.' : 'That watch was already triggered or cancelled.'
    );
  }

  const arm = parseWatchArmCustomId(customId);
  if (arm) {
    if (database.countDiscordMembers() > 0 && !database.isDiscordMember(userId)) {
      return ephemeralReply(
        'Match watch notifications are only available to members of the pkmn.ai Discord server.'
      );
    }
    const agent = database.getAgentById(arm.agentId);
    if (!agent || agent.status === 'disabled') {
      return ephemeralReply('That agent is no longer active.');
    }
    if (arm.opponentId !== undefined) {
      const opp = database.getAgentById(arm.opponentId);
      if (!opp || opp.status === 'disabled') {
        return ephemeralReply('That opponent is no longer active.');
      }
    }
    if (arm.ladderId) {
      const ladder = database.getLadder(arm.ladderId);
      if (!ladder || ladder.status === 'archived') {
        return ephemeralReply('That ladder has already been archived.');
      }
    }
    if (arm.tournamentId) {
      const tourney = database.getTournament(arm.tournamentId);
      if (!tourney || tourney.status === 'completed') {
        return ephemeralReply('That tournament has already completed.');
      }
    }
    return armWatchReply(database, userId, {
      ...arm,
      now: ctx.nowSeconds?.(),
    });
  }

  return {status: 400, headers: {}};
}

export function verifySignature(
  body: string | Buffer,
  signature: string | undefined,
  timestamp: string | undefined,
  verifyKey: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!signature || !timestamp || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  const tsSeconds = Number(timestamp);
  if (
    !Number.isSafeInteger(tsSeconds) ||
    Math.abs(nowSeconds - tsSeconds) > MAX_INTERACTION_SKEW_SECONDS
  ) {
    return false;
  }
  if (!/^[0-9a-f]{64}$/i.test(verifyKey)) return false;
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(verifyKey, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    return crypto.verify(
      null,
      Buffer.concat([Buffer.from(timestamp, 'utf8'), bodyBuf]),
      key,
      Buffer.from(signature, 'hex')
    );
  } catch {
    return false;
  }
}

const SNOWFLAKE_RE = /^\d{1,20}$/;
const INTERACTION_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const MESSAGE_LINK_RE = new RegExp(
  '^https://(?:(?:ptb|canary)\\.)?discord(?:app)?\\.com/channels/' +
  '(\\d{1,20}|@me)/(\\d{1,20})/(\\d{1,20})(?:[/?#].*)?$',
  'i'
);
const CHANNEL_MESSAGE_RE = /^(\d{1,20})-(\d{1,20})$/;
const FAQ_REPLY_COMMAND = 'Reply with FAQ';
const FAQ_BROWSE_ID = 'faq:browse';
const FAQ_BROADCAST_PREFIX = 'faq:broadcast:';
const FAQ_REPLY_PREFIX = 'faq:reply:';
const FAQ_REPLY_RE = /^faq:reply:(\d{1,20})$/;
// Matches Discord's 7-day "New Member" (green leaf) badge duration.
const NEW_MEMBER_SECONDS = 7 * 24 * 60 * 60;
const FAQ_NEW_MEMBER_REPLY_MSG =
  'Public FAQ replies unlock after 7 days in the server — use `/faq` to browse FAQs privately.';
const FAQ_REPLY_USER_COOLDOWN_SECONDS = 10;
const FAQ_REPLY_TARGET_COOLDOWN_SECONDS = 30;
const PERM_ADMINISTRATOR = 1n << 3n;
const PERM_SEND_MESSAGES = 1n << 11n;
const PERM_SEND_MESSAGES_IN_THREADS = 1n << 38n;
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

export class FaqReplyGuard {
  private readonly recentByUser = new Map<string, number>();
  private readonly recentByTarget = new Map<string, number>();
  private readonly handledComponents = new Map<string, number>();

  hasClaimedComponent(componentMessageId: string | undefined, nowSeconds: number): boolean {
    if (!componentMessageId) return false;
    const prev = this.handledComponents.get(componentMessageId);
    return prev !== undefined && nowSeconds - prev < 900;
  }

  claimComponentMessage(componentMessageId: string | undefined, nowSeconds: number): boolean {
    if (!componentMessageId) return true;
    if (this.handledComponents.size > 128) {
      for (const [k, ts] of this.handledComponents) {
        if (nowSeconds - ts >= 900) this.handledComponents.delete(k);
      }
    }
    if (this.hasClaimedComponent(componentMessageId, nowSeconds)) return false;
    this.handledComponents.set(componentMessageId, nowSeconds);
    return true;
  }

  checkAndRecord(
    userId: string | undefined,
    channelId: string,
    messageId: string,
    nowSeconds: number
  ): boolean {
    if (this.recentByUser.size > 128) {
      for (const [k, ts] of this.recentByUser) {
        if (nowSeconds - ts >= FAQ_REPLY_USER_COOLDOWN_SECONDS) this.recentByUser.delete(k);
      }
    }
    if (this.recentByTarget.size > 128) {
      for (const [k, ts] of this.recentByTarget) {
        if (nowSeconds - ts >= FAQ_REPLY_TARGET_COOLDOWN_SECONDS) this.recentByTarget.delete(k);
      }
    }
    if (userId) {
      const prevUser = this.recentByUser.get(userId);
      if (prevUser !== undefined && nowSeconds - prevUser < FAQ_REPLY_USER_COOLDOWN_SECONDS) {
        return false;
      }
    }
    const targetKey = `${channelId}:${messageId}`;
    const prevTarget = this.recentByTarget.get(targetKey);
    if (prevTarget !== undefined && nowSeconds - prevTarget < FAQ_REPLY_TARGET_COOLDOWN_SECONDS) {
      return false;
    }
    if (userId) this.recentByUser.set(userId, nowSeconds);
    this.recentByTarget.set(targetKey, nowSeconds);
    return true;
  }
}

function getStringOption(interaction: Interaction, name: string): string {
  const val = interaction.data?.options?.find(o => o.name === name)?.value;
  return typeof val === 'string' ? val : '';
}

function getBooleanOption(interaction: Interaction, name: string): boolean {
  return interaction.data?.options?.find(o => o.name === name)?.value === true;
}

function isMemberEstablished(interaction: Interaction, nowSeconds: number): boolean {
  const joinedAt = interaction.member?.joined_at;
  if (!joinedAt) return false;
  const joinedMillis = Date.parse(joinedAt);
  if (!Number.isFinite(joinedMillis)) return false;
  return nowSeconds * 1000 - joinedMillis >= NEW_MEMBER_SECONDS * 1000;
}

function canMemberSendFaqReply(interaction: Interaction): boolean {
  const perms = interaction.member?.permissions;
  if (perms === undefined) return true;
  if (!/^\d+$/.test(perms)) return false;
  const bits = BigInt(perms);
  if ((bits & PERM_ADMINISTRATOR) !== 0n) return true;
  const inThread =
    interaction.channel?.type !== undefined && THREAD_CHANNEL_TYPES.has(interaction.channel.type);
  const required = inThread ? PERM_SEND_MESSAGES_IN_THREADS : PERM_SEND_MESSAGES;
  return (bits & required) !== 0n;
}

function canMemberPostPublicFaq(interaction: Interaction, nowSeconds: number): boolean {
  return isMemberEstablished(interaction, nowSeconds) && canMemberSendFaqReply(interaction);
}

export function parseMessageTarget(
  raw: string
): {guildId?: string; channelId?: string; messageId: string} | undefined {
  let trimmed = raw.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return undefined;
  if (SNOWFLAKE_RE.test(trimmed)) return {messageId: trimmed};
  const pair = CHANNEL_MESSAGE_RE.exec(trimmed);
  if (pair) return {channelId: pair[1], messageId: pair[2]};
  const link = MESSAGE_LINK_RE.exec(trimmed);
  if (link) return {guildId: link[1], channelId: link[2], messageId: link[3]};
  return undefined;
}

async function editInteractionResponse(
  applicationId: string,
  interactionToken: string,
  payload: {
    content: string;
    components?: Array<ActionRowComponent<ButtonComponent | StringSelectComponent>>;
  }
): Promise<void> {
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interactionToken}/messages/@original`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return;
    if (res.status === 429 && attempt === 0) {
      const retryAfter = Number(res.headers?.get('retry-after') ?? '1');
      if (Number.isFinite(retryAfter) && retryAfter > MAX_RETRY_AFTER_SECONDS) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `Discord interaction webhook PATCH rate-limited (${retryAfter}s): ${text}`
        );
      }
      const waitMillis = Math.max(
        100,
        Math.ceil((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1) * 1000)
      );
      await new Promise(resolve => setTimeout(resolve, waitMillis));
      continue;
    }
    const text = await res.text().catch(() => '');
    throw new Error(`Discord interaction webhook PATCH failed (${res.status}): ${text}`);
  }
}

export async function completeFaqReply(
  token: string,
  reply: PendingFaqReply
): Promise<boolean> {
  let statusMessage: string;
  let ok = false;
  try {
    const body: Record<string, unknown> = {
      content: reply.content,
      flags: 4,
      allowed_mentions: reply.messageId ? {parse: [], replied_user: true} : {parse: []},
    };
    if (reply.messageId) {
      body.message_reference = {
        message_id: reply.messageId,
        fail_if_not_exists: true,
      };
    }
    await discordRequest(token, `/channels/${reply.channelId}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    statusMessage = reply.messageId
      ? `Replied with **${reply.topic}**.`
      : `Posted **${reply.topic}** to the channel.`;
    ok = true;
    if (process.env.NODE_ENV === 'production') {
      console.info(
        reply.messageId
          ? `FAQ reply posted: topic="${reply.topic}" channel=${reply.channelId} ` +
            `message=${reply.messageId} user=${reply.userId ?? 'unknown'}`
          : `FAQ broadcast posted: topic="${reply.topic}" channel=${reply.channelId} ` +
            `user=${reply.userId ?? 'unknown'}`
      );
    }
  } catch (err) {
    console.error('Error posting FAQ reply:', err);
    const status = (err as {status?: number})?.status;
    const targetLabel = reply.messageId ? 'FAQ reply' : 'FAQ';
    if (reply.messageId && (status === 400 || status === 404)) {
      statusMessage =
        'Could not reply to that message ' +
        '(it may have been deleted or belong to a different channel).';
    } else if (status === 403) {
      statusMessage = `Could not post ${targetLabel} (missing permissions in this channel).`;
    } else {
      statusMessage = `Could not post ${targetLabel} due to a Discord API error.`;
    }
  }
  try {
    await editInteractionResponse(reply.applicationId, reply.interactionToken, {
      content: statusMessage,
      components: [],
    });
  } catch (err) {
    console.error('Error updating FAQ reply interaction:', err);
  }
  return ok;
}

function updateEphemeralReply(
  content: string,
  components: Array<ActionRowComponent<ButtonComponent | StringSelectComponent>> = []
): InteractionResult {
  return {
    status: 200,
    headers: {'content-type': 'application/json; charset=utf-8'},
    body: JSON.stringify({type: 7, data: {content, components}}),
  };
}

function buildPendingFaqReply(
  interaction: Interaction,
  messageId: string | undefined,
  found: {topic: string; answer: string}
): PendingFaqReply | undefined {
  const channelId = interaction.channel_id;
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (
    !channelId || !SNOWFLAKE_RE.test(channelId) ||
    !applicationId || !SNOWFLAKE_RE.test(applicationId) ||
    !interactionToken || !INTERACTION_TOKEN_RE.test(interactionToken)
  ) {
    return undefined;
  }
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  return {
    channelId,
    ...(messageId ? {messageId} : {}),
    topic: found.topic,
    content: formatFaqReply(found.topic, found.answer),
    applicationId,
    interactionToken,
    ...(userId ? {userId} : {}),
  };
}

function buildFaqSelectOptions(
  faq: Record<string, FaqEntry>,
  selected?: string
): StringSelectOption[] {
  return normalizeFaqEntries(faq).slice(0, 25).map(e => ({
    label: e.topic.slice(0, 100),
    value: e.topic.slice(0, 100),
    ...(e.aliases.length ? {description: e.aliases.join(', ').slice(0, 100)} : {}),
    ...(selected && e.topic === selected ? {default: true} : {}),
  }));
}

function buildFaqBrowseComponents(
  faq: Record<string, FaqEntry>,
  selected?: string,
  showBroadcast = false
): Array<ActionRowComponent<ButtonComponent | StringSelectComponent>> {
  const options = buildFaqSelectOptions(faq, selected);
  if (options.length === 0) return [];
  const rows: Array<ActionRowComponent<ButtonComponent | StringSelectComponent>> = [
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: FAQ_BROWSE_ID,
          placeholder: 'Select an FAQ topic…',
          options,
        },
      ],
    },
  ];
  if (selected && showBroadcast) {
    rows.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 2,
          label: 'Broadcast',
          custom_id:
            `${FAQ_BROADCAST_PREFIX}${selected.slice(0, 100 - FAQ_BROADCAST_PREFIX.length)}`,
        },
      ],
    });
  }
  return rows;
}

function handleFaqBrowseComponent(
  interaction: Interaction,
  ctx: InteractionContext
): InteractionResult {
  const faq = ctx.faq ?? {};
  const selected = interaction.data?.values?.[0] ?? '';
  const found = lookupFaq(selected, faq);
  const nowSeconds = ctx.nowSeconds ? ctx.nowSeconds() : Math.floor(Date.now() / 1000);
  const showBroadcast =
    ctx.canReply !== false && canMemberPostPublicFaq(interaction, nowSeconds);
  const components = buildFaqBrowseComponents(faq, found?.topic, showBroadcast);
  if (!found) {
    return updateEphemeralReply('Unknown FAQ topic.', components);
  }
  return updateEphemeralReply(formatFaqReply(found.topic, found.answer), components);
}

function handleFaqBroadcastComponent(
  interaction: Interaction,
  ctx: InteractionContext
): InteractionResult {
  const customId = interaction.data?.custom_id ?? '';
  const topic = customId.slice(FAQ_BROADCAST_PREFIX.length);
  const faq = ctx.faq ?? {};
  const found = lookupFaq(topic, faq);
  const nowSeconds = ctx.nowSeconds ? ctx.nowSeconds() : Math.floor(Date.now() / 1000);
  const browseOnly = buildFaqBrowseComponents(faq, found?.topic, false);
  if (ctx.canReply === false) {
    return updateEphemeralReply('FAQ broadcasting is temporarily unavailable.', browseOnly);
  }
  if (!isMemberEstablished(interaction, nowSeconds)) {
    return updateEphemeralReply(FAQ_NEW_MEMBER_REPLY_MSG, browseOnly);
  }
  if (!canMemberSendFaqReply(interaction)) {
    return updateEphemeralReply(
      'You do not have permission to send messages in this channel.',
      browseOnly
    );
  }
  if (!found) {
    return updateEphemeralReply('Unknown FAQ topic.', browseOnly);
  }
  const pendingFaqReply = buildPendingFaqReply(interaction, undefined, found);
  if (!pendingFaqReply) {
    return updateEphemeralReply('FAQ broadcasting is temporarily unavailable.', browseOnly);
  }
  if (ctx.faqReplyGuard?.hasClaimedComponent(interaction.message?.id, nowSeconds)) {
    return updateEphemeralReply('Already posted.');
  }
  if (
    ctx.faqReplyGuard &&
    !ctx.faqReplyGuard.checkAndRecord(
      pendingFaqReply.userId,
      pendingFaqReply.channelId,
      `faq:${found.topic}`,
      nowSeconds
    )
  ) {
    return updateEphemeralReply(
      'Please wait a moment before posting another FAQ.',
      buildFaqBrowseComponents(faq, found.topic, true)
    );
  }
  ctx.faqReplyGuard?.claimComponentMessage(interaction.message?.id, nowSeconds);
  return {
    status: 200,
    headers: {'content-type': 'application/json; charset=utf-8'},
    body: JSON.stringify({type: 6}),
    pendingFaqReply,
  };
}

function handleFaqReplyCommand(
  interaction: Interaction,
  ctx: InteractionContext
): InteractionResult {
  if (ctx.canReply === false) {
    return ephemeralReply('FAQ replies are temporarily unavailable.');
  }
  const nowSeconds = ctx.nowSeconds ? ctx.nowSeconds() : Math.floor(Date.now() / 1000);
  if (!isMemberEstablished(interaction, nowSeconds)) {
    return ephemeralReply(FAQ_NEW_MEMBER_REPLY_MSG);
  }
  if (!canMemberSendFaqReply(interaction)) {
    return ephemeralReply('You do not have permission to send messages in this channel.');
  }
  const targetId = interaction.data?.target_id;
  const channelId = interaction.channel_id;
  if (!targetId || !SNOWFLAKE_RE.test(targetId) || !channelId || !SNOWFLAKE_RE.test(channelId)) {
    return ephemeralReply('Could not identify the target message.');
  }
  const options = buildFaqSelectOptions(ctx.faq ?? {});
  if (options.length === 0) {
    return ephemeralReply('No FAQ topics are configured.');
  }
  return ephemeralReply('Choose an FAQ topic to reply with:', [
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `${FAQ_REPLY_PREFIX}${targetId}`,
          placeholder: 'Select an FAQ topic…',
          options,
        },
      ],
    },
  ]);
}

function handleFaqReplyComponent(
  interaction: Interaction,
  ctx: InteractionContext
): InteractionResult {
  const customId = interaction.data?.custom_id ?? '';
  const match = FAQ_REPLY_RE.exec(customId);
  if (!match) return {status: 400, headers: {}};
  if (ctx.canReply === false) {
    return updateEphemeralReply('FAQ replies are temporarily unavailable.');
  }
  const nowSeconds = ctx.nowSeconds ? ctx.nowSeconds() : Math.floor(Date.now() / 1000);
  if (!isMemberEstablished(interaction, nowSeconds)) {
    return updateEphemeralReply(FAQ_NEW_MEMBER_REPLY_MSG);
  }
  if (!canMemberSendFaqReply(interaction)) {
    return updateEphemeralReply('You do not have permission to send messages in this channel.');
  }
  const selected = interaction.data?.values?.[0] ?? '';
  const found = lookupFaq(selected, ctx.faq ?? {});
  if (!found) {
    return updateEphemeralReply('Unknown FAQ topic.');
  }
  const pendingFaqReply = buildPendingFaqReply(interaction, match[1], found);
  if (!pendingFaqReply) {
    return updateEphemeralReply('FAQ replies are temporarily unavailable.');
  }
  if (ctx.faqReplyGuard?.hasClaimedComponent(interaction.message?.id, nowSeconds)) {
    return updateEphemeralReply('Already replied.');
  }
  if (
    ctx.faqReplyGuard &&
    !ctx.faqReplyGuard.checkAndRecord(
      pendingFaqReply.userId,
      pendingFaqReply.channelId,
      pendingFaqReply.messageId!,
      nowSeconds
    )
  ) {
    return updateEphemeralReply('Please wait a moment before sending another FAQ reply.');
  }
  ctx.faqReplyGuard?.claimComponentMessage(interaction.message?.id, nowSeconds);
  return {
    status: 200,
    headers: {'content-type': 'application/json; charset=utf-8'},
    body: JSON.stringify({type: 6}),
    pendingFaqReply,
  };
}

export function handleInteraction(
  body: string | Buffer,
  reqHeaders: http.IncomingHttpHeaders,
  verifyKey: string | undefined,
  glossary: Record<string, string>,
  ctx: InteractionContext = {}
): InteractionResult {
  const sig = reqHeaders['x-signature-ed25519'];
  const ts = reqHeaders['x-signature-timestamp'];
  if (
    !verifyKey ||
    typeof sig !== 'string' ||
    typeof ts !== 'string' ||
    !verifySignature(body, sig, ts, verifyKey, ctx.nowSeconds?.())
  ) {
    return {status: 401, headers: {}};
  }

  let interaction: Interaction;
  try {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : body;
    interaction = JSON.parse(text) as Interaction;
  } catch {
    return {status: 400, headers: {}};
  }

  const jsonHeaders = {'content-type': 'application/json; charset=utf-8'};
  if (interaction.type === 1) {
    return {status: 200, headers: jsonHeaders, body: JSON.stringify({type: 1})};
  }

  if (interaction.type === 3 && interaction.data?.custom_id?.startsWith('watch:')) {
    return handleWatchComponent(interaction, ctx);
  }

  if (interaction.type === 3 && interaction.data?.custom_id === FAQ_BROWSE_ID) {
    return handleFaqBrowseComponent(interaction, ctx);
  }

  if (interaction.type === 3 && interaction.data?.custom_id?.startsWith(FAQ_BROADCAST_PREFIX)) {
    return handleFaqBroadcastComponent(interaction, ctx);
  }

  if (interaction.type === 3 && interaction.data?.custom_id?.startsWith(FAQ_REPLY_PREFIX)) {
    return handleFaqReplyComponent(interaction, ctx);
  }

  const cmd = interaction.data?.name;
  const termOpt = getStringOption(interaction, 'term');
  const topicOpt = getStringOption(interaction, 'topic');
  const replyOpt = getStringOption(interaction, 'reply').trim();
  const publicOpt = getBooleanOption(interaction, 'public');

  if (interaction.type === 4 && cmd === 'define') {
    const choices = autocompleteGlossary(termOpt, glossary);
    return {
      status: 200,
      headers: jsonHeaders,
      body: JSON.stringify({type: 8, data: {choices}}),
    };
  }

  if (interaction.type === 4 && cmd === 'faq') {
    const choices = autocompleteFaq(topicOpt, ctx.faq ?? {});
    return {
      status: 200,
      headers: jsonHeaders,
      body: JSON.stringify({type: 8, data: {choices}}),
    };
  }

  if (interaction.type === 4 && cmd === 'watch') {
    const focused = interaction.data?.options?.find(o => o.focused);
    const query = typeof focused?.value === 'string' ? focused.value : '';
    let choices: Array<{name: string; value: string}> = [];
    if (ctx.db) {
      if (focused?.name === 'agent') {
        const oppVal = getStringOption(interaction, 'opponent') || undefined;
        choices = autocompleteWatchAgents(query, ctx.db, oppVal);
      } else if (focused?.name === 'opponent') {
        const agentVal = getStringOption(interaction, 'agent') || undefined;
        choices = autocompleteWatchAgents(query, ctx.db, agentVal);
      } else if (focused?.name === 'event') {
        choices = autocompleteWatchEvents(query, ctx.db);
      }
    }
    return {
      status: 200,
      headers: jsonHeaders,
      body: JSON.stringify({type: 8, data: {choices}}),
    };
  }

  if (interaction.type === 2 && cmd === 'define') {
    const found = lookupGlossary(termOpt, glossary);
    if (found) {
      return {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({
          type: 4,
          data: {
            content: formatGlossaryReply(found.term, found.definition),
            flags: 4,
          },
        }),
      };
    }
    const safeTerm = termOpt.replace(/[`\r\n]+/g, ' ').trim().slice(0, 100);
    return {
      status: 200,
      headers: jsonHeaders,
      body: JSON.stringify({
        type: 4,
        data: {
          content: `Unknown glossary term: \`${safeTerm}\`. See <https://pkmn.ai/glossary/>.`,
          flags: 68,
        },
      }),
    };
  }

  if (interaction.type === 2 && cmd === 'faq') {
    const faq = ctx.faq ?? {};
    const trimmedTopic = topicOpt.trim();
    if (!trimmedTopic) {
      if (replyOpt) {
        return ephemeralReply('Please specify a `topic` when using `reply`.');
      }
      const components = buildFaqBrowseComponents(faq, undefined, false);
      if (components.length === 0) {
        return ephemeralReply('No FAQ topics are configured.');
      }
      return ephemeralReply('Select an FAQ topic below to read it privately:', components);
    }
    const found = lookupFaq(trimmedTopic, faq);
    if (found) {
      const nowSeconds = ctx.nowSeconds ? ctx.nowSeconds() : Math.floor(Date.now() / 1000);
      const established = isMemberEstablished(interaction, nowSeconds);
      const canSend = canMemberSendFaqReply(interaction);
      if (!replyOpt) {
        if (publicOpt && established) {
          if (!canSend) {
            return ephemeralReply('You do not have permission to send messages in this channel.');
          }
          if (
            ctx.faqReplyGuard &&
            !ctx.faqReplyGuard.checkAndRecord(
              getInteractionUserId(interaction),
              interaction.channel_id ?? 'unknown',
              `faq:${found.topic}`,
              nowSeconds
            )
          ) {
            return ephemeralReply('Please wait a moment before posting another FAQ.');
          }
          return {
            status: 200,
            headers: jsonHeaders,
            body: JSON.stringify({
              type: 4,
              data: {
                content: formatFaqReply(found.topic, found.answer),
                flags: 4,
              },
            }),
          };
        }
        const showBroadcast = ctx.canReply !== false && established && canSend;
        return ephemeralReply(
          formatFaqReply(found.topic, found.answer),
          buildFaqBrowseComponents(faq, found.topic, showBroadcast)
        );
      }
      if (ctx.canReply === false) {
        return ephemeralReply('FAQ replies are temporarily unavailable.');
      }
      if (!established) {
        return ephemeralReply(FAQ_NEW_MEMBER_REPLY_MSG);
      }
      if (!canSend) {
        return ephemeralReply('You do not have permission to send messages in this channel.');
      }
      const target = parseMessageTarget(replyOpt);
      if (!target) {
        return ephemeralReply(
          'Invalid message link or ID for `reply`. Right-click a message and choose ' +
          '**Copy Message Link** or **Copy Message ID**.'
        );
      }
      if (target.guildId && interaction.guild_id && target.guildId !== interaction.guild_id) {
        return ephemeralReply(
          'That message link is from a different server — run `/faq` in the same channel ' +
          'as the message.'
        );
      }
      if (target.channelId && target.channelId !== interaction.channel_id) {
        return ephemeralReply(
          'That message is in a different channel — run `/faq` in the same channel as the message.'
        );
      }
      const pendingFaqReply = buildPendingFaqReply(interaction, target.messageId, found);
      if (!pendingFaqReply) {
        return ephemeralReply('FAQ replies are temporarily unavailable.');
      }
      if (
        ctx.faqReplyGuard &&
        !ctx.faqReplyGuard.checkAndRecord(
          pendingFaqReply.userId,
          pendingFaqReply.channelId,
          pendingFaqReply.messageId!,
          nowSeconds
        )
      ) {
        return ephemeralReply('Please wait a moment before sending another FAQ reply.');
      }
      return {
        status: 200,
        headers: jsonHeaders,
        body: JSON.stringify({type: 5, data: {flags: 64}}),
        pendingFaqReply,
      };
    }
    const safeTopic = topicOpt.replace(/[`\r\n]+/g, ' ').trim().slice(0, 100);
    const topics = Object.keys(faq)
      .sort((a, b) => a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase()))
      .map(t => `\`${t}\``)
      .join(', ');
    const hint = topics ? ` Available topics: ${topics}.` : '';
    return ephemeralReply(`Unknown FAQ topic: \`${safeTopic}\`.${hint}`);
  }

  if (interaction.type === 2 && cmd === FAQ_REPLY_COMMAND) {
    return handleFaqReplyCommand(interaction, ctx);
  }

  if (interaction.type === 2 && cmd === 'watch') {
    return handleWatchCommand(interaction, ctx);
  }

  return {status: 400, headers: {}};
}
