import {parseArgs as parseNodeArgs} from 'util';

import type * as ratings from '../server/ratings';

export interface Command {
  lineNumber: number;
  raw: string;
  tokens: string[];
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  'open-ladders',
  'pending',
  'disabled',
  'no-guild',
  'banned',
  'none',
  'pass',
  'fail',
  'all',
  'heartbeats',
  'logs',
  'archive',
  'off',
  'notified',
  'balanced',
  'help',
]);

export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '\'' | '"' | undefined;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '\'') {
      if (ch === '\'') {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === '\\' && i + 1 < line.length) {
        i++;
        const next = line[i];
        if (next === 'n') current += '\n';
        else if (next === 't') current += '\t';
        else if (next === 'r') current += '\r';
        else current += next;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes: `#` starts an inline comment when at start-of-token and followed by
    // whitespace or EOL (so tournament titles or anchors like `#1` remain ordinary tokens).
    if (ch === '#' && !inToken && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      break;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i++;
      current += line[i];
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new Error(`Unterminated ${quote} quote in mock command: ${line}`);
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

export function parseCommandTokens(
  tokens: string[],
  lineNumber = 1,
  raw = tokens.join(' ')
): Command {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const pushFlag = (key: string, val: string) => {
    const list = flags.get(key) ?? [];
    list.push(val);
    flags.set(key, list);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=');
      if (eq > 2) {
        pushFlag(tok.slice(2, eq), tok.slice(eq + 1));
      } else {
        const key = tok.slice(2);
        const next = tokens[i + 1];
        if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
          pushFlag(key, 'true');
        } else {
          pushFlag(key, next);
          i++;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return {lineNumber, raw, tokens, positional, flags};
}

export function parseScript(script: string): Command[] {
  const rawLines = script.replace(/\r\n/g, '\n').split('\n');
  const commands: Command[] = [];
  let acc = '';
  let startLine = 1;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx];
    const trimmed = raw.trim();
    if (!acc) {
      if (!trimmed || trimmed.startsWith('#')) continue;
      startLine = idx + 1;
    } else if (trimmed.startsWith('#')) {
      continue;
    }

    if (raw.endsWith('\\') && !raw.endsWith('\\\\')) {
      acc += `${raw.slice(0, -1)} `;
      continue;
    }
    acc += raw;
    const tokens = tokenize(acc);
    acc = '';
    if (tokens.length > 0) {
      commands.push(parseCommandTokens(tokens, startLine, tokens.join(' ')));
    }
  }

  if (acc.trim()) {
    const tokens = tokenize(acc);
    if (tokens.length > 0) {
      commands.push(parseCommandTokens(tokens, startLine, tokens.join(' ')));
    }
  }
  return commands;
}

export function getFlag(cmd: Command, key: string): string | undefined {
  const vals = cmd.flags.get(key);
  return vals?.[vals.length - 1];
}

export function hasFlag(cmd: Command, key: string): boolean {
  return cmd.flags.has(key);
}

export function parseDurationSeconds(spec: string): number {
  const m = /^([+-]?\d+(?:\.\d+)?)(ms|s|m|h|d|w)?$/i.exec(spec.trim());
  if (!m) {
    throw new Error(`Invalid duration "${spec}" (expected e.g. 30s, 10m, 2h, 14d)`);
  }
  const value = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  const mult =
    unit === 'ms' ? 0.001
    : unit === 's' ? 1
    : unit === 'm' ? 60
    : unit === 'h' ? 3600
    : unit === 'd' ? 86400
    : 7 * 86400;
  return Math.round(value * mult);
}

export function parseTimestampSpec(
  spec: string,
  currentNow: number,
  anchorNow: number
): number {
  const trimmed = spec.trim();
  if (trimmed === 'now') return anchorNow;
  if (trimmed.startsWith('now+') || trimmed.startsWith('now-')) {
    return anchorNow + parseDurationSeconds(trimmed.slice(3));
  }
  if (trimmed.startsWith('+') || trimmed.startsWith('-')) {
    return currentNow + parseDurationSeconds(trimmed);
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parsedMillis = Date.parse(trimmed);
  if (!Number.isNaN(parsedMillis)) {
    return Math.floor(parsedMillis / 1000);
  }
  throw new Error(`Invalid timestamp specification "${spec}"`);
}

export function parseBytesSpec(spec: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(spec.trim());
  if (!m) throw new Error(`Invalid byte size "${spec}"`);
  const val = Number(m[1]);
  const unit = (m[2] ?? 'mb').toLowerCase();
  const mult =
    unit === 'b' ? 1
    : unit === 'kb' ? 1024
    : unit === 'gb' ? 1024 * 1024 * 1024
    : 1024 * 1024;
  return Math.round(val * mult);
}

export function normalizeMatchCategory(
  g1: ratings.GameOutcome,
  g2: ratings.GameOutcome
): ratings.MatchCategory {
  return `${g1}${g2}`;
}

export function parseExplicitOutcome(raw: string): ratings.MatchCategory {
  const valid = new Set<ratings.MatchCategory>([
    'WW', 'WT', 'TW', 'WL', 'LW', 'TT', 'TL', 'LT', 'LL',
  ]);
  if (!valid.has(raw as ratings.MatchCategory)) {
    throw new Error(
      `Invalid match --outcome "${raw}" (expected WW, WT, TW, WL, LW, TT, TL, LT, or LL)`
    );
  }
  return raw as ratings.MatchCategory;
}

export const CLI_USAGE = [
  'Usage:',
  '  mock seed [--db <path>] [--public-dir <dir>] [--now <ts>]',
  '  mock [-f <scenario.mock>] [--db <path>] [--server <url>] [--secret <tok>] [--now <ts>]',
  '  mock <command> [args...] [--db <path>] [--server <url>] [--secret <tok>]',
  '  mock < tools/scenarios/seed.mock',
  '',
  'Declarative Commands:',
  '  reset [--seed <n>] [--now <ts>] [--open-ladders]',
  '  time <+dur|-dur|now|now-dur|iso|unix>',
  '  rng <seed>',
  '  register <name> [--owner <gh[:smogon]>...] [--pending|--disabled] [--logo <file|auto>]' +
    ' [--company <name>] [--company-url <url>]',
  '  qualify <agent> | disable <agent> | reassign <gh> <agent|--none> | ' +
    'refund-cooldown <agent> [slot|smoke]',
  '  discord <link|unlink|sync> ...',
  '  ladder <open|status|add|rotate|anchor|teams|archive> ...',
  '  submit <agent> [<ver>] [<ladder>[=<rating>] ...] [--smoke <pass|pending|fail>] ...',
  '  smoke [<agent>[@<ver>]|all] [--pass|--fail] [--error <msg>]',
  '  quarantine <agent>[@<ver>] [--reason <msg>] | unquarantine <agent>[@<ver>]',
  '  play [<count>] [--ladder <ladders>] [--over <dur>] [--tie-rate <p>] [--fault-rate <p>]',
  '  settle [<ladders|all>] [--over <dur>] [--max <n>] [--heartbeats]',
  '  match <ladder> <p1>[@<ver>] <p2>[@<ver>] [--count <n>] [--outcome <cat>] ...',
  '  live <match|idle|stale> ...',
  '  tournament <create|enter|seed|start|play|broadcast|complete> ...',
  '  wiki <slug> [--by <gh>] [--visibility <vis>] (--content <djot> | --file <path>)',
  '  render',
  '  simulate [<steps>] [--interval <millis>] [--matches <n>] [--ladder <ladders>] [--over <dur>]',
].join('\n');

export interface GlobalCliFlags {
  scenarioFile?: string;
  dbPath?: string;
  publicDir?: string;
  serverUrl?: string;
  arenaSecret?: string;
  now?: string;
  help: boolean;
  remaining: string[];
}

// Extracts global CLI flags without hijacking subcommand-scoped flags like `wiki --file` or
// `reset --now`: `-f`/`--file` is only global before the first command token, and `--now` is only
// global before a command or for `mock seed`.
export function extractGlobalCliFlags(argv: string[]): GlobalCliFlags {
  const out: GlobalCliFlags = {help: false, remaining: []};
  const globalTokens: string[] = [];
  let commandToken: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flagName = arg.startsWith('--')
      ? (eq > 2 ? arg.slice(2, eq) : arg.slice(2))
      : undefined;

    const isAlwaysGlobalValue =
      flagName === 'db' || flagName === 'public-dir' || flagName === 'server' ||
      flagName === 'secret';
    const isLeadingFile = !commandToken && (arg === '-f' || flagName === 'file');
    const isGlobalNow = (!commandToken || commandToken === 'seed') && flagName === 'now';
    const isLeadingHelp = !commandToken && (arg === '-h' || arg === '--help');

    if (isLeadingHelp) {
      globalTokens.push(arg);
    } else if (isAlwaysGlobalValue || isLeadingFile || isGlobalNow) {
      if (eq < 0 && i + 1 < argv.length) {
        // Inline value so negative durations like `--now -2d` are not misread as short flags.
        const canonical = arg === '-f' ? '--file' : arg;
        globalTokens.push(`${canonical}=${argv[++i]}`);
      } else {
        globalTokens.push(arg);
      }
    } else {
      if (!commandToken && !arg.startsWith('-')) commandToken = arg;
      out.remaining.push(arg);
    }
  }

  const {values} = parseNodeArgs({
    args: globalTokens,
    options: {
      file: {type: 'string', short: 'f'},
      db: {type: 'string'},
      'public-dir': {type: 'string'},
      server: {type: 'string'},
      secret: {type: 'string'},
      now: {type: 'string'},
      help: {type: 'boolean', short: 'h', default: false},
    },
    allowPositionals: false,
    strict: true,
  });

  out.scenarioFile = values.file;
  out.dbPath = values.db;
  out.publicDir = values['public-dir'];
  out.serverUrl = values.server;
  out.arenaSecret = values.secret;
  out.now = values.now;
  out.help = values.help;
  return out;
}

