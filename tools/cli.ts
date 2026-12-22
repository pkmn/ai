import {parseArgs as parseNodeArgs} from 'util';

export interface LongFlagSpec {
  booleanFlags?: Iterable<string>;
  valueFlags?: Iterable<string>;
  allowNegativePositionals?: boolean;
  rejectEmptyValue?: boolean;
}

export interface ParsedLongFlags {
  positional: string[];
  flags: Map<string, string>;
}

// Wraps Node's `util.parseArgs` to support `--bool=true` / `--bool=false` syntax, negative numeric
// positionals, and uniform unknown-flag / missing-value error messages across repo CLIs.
export function parseLongFlags(
  argv: readonly string[],
  spec: LongFlagSpec
): ParsedLongFlags {
  const boolSet = new Set(spec.booleanFlags ?? []);
  const valSet = new Set(spec.valueFlags ?? []);
  const options: Record<string, {type: 'boolean' | 'string'}> = {};
  for (const name of boolSet) options[name] = {type: 'boolean'};
  for (const name of valSet) {
    if (!(name in options)) options[name] = {type: 'string'};
  }

  const parsed = parseNodeArgs({
    args: argv,
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const positional: string[] = [];
  const flags = new Map<string, string>();
  const seenNegIndices = new Set<number>();
  for (const token of parsed.tokens) {
    if (token.kind === 'positional') {
      positional.push(token.value);
    } else if (token.kind === 'option') {
      if (spec.allowNegativePositionals && /^-\d/.test(argv[token.index])) {
        if (!seenNegIndices.has(token.index)) {
          seenNegIndices.add(token.index);
          positional.push(argv[token.index]);
        }
        continue;
      }
      if (!token.rawName.startsWith('--') || !(token.name in options)) {
        throw new Error(`Unknown flag "${token.rawName}"`);
      }
      const opt = options[token.name];
      if (opt.type === 'boolean') {
        if (token.inlineValue) {
          if (token.value === 'true') {
            flags.set(token.name, 'true');
          } else if (token.value === 'false') {
            flags.delete(token.name);
          } else {
            throw new Error(`Invalid boolean value for ${token.rawName}: "${String(token.value)}"`);
          }
        } else {
          flags.set(token.name, 'true');
        }
      } else {
        if (typeof token.value !== 'string' || (spec.rejectEmptyValue && !token.value)) {
          throw new Error(`Missing value for ${token.rawName}`);
        }
        flags.set(token.name, token.value);
      }
    }
  }
  return {positional, flags};
}

export function parseIntFlag(
  raw: string | undefined,
  name: string,
  opts: {fallback?: number; min?: number; max?: number} = {}
): number | undefined {
  if (raw === undefined) return opts.fallback;
  const trimmed = raw.trim();
  const val = Number(trimmed);
  if (
    !trimmed ||
    !Number.isInteger(val) ||
    (opts.min !== undefined && val < opts.min) ||
    (opts.max !== undefined && val > opts.max)
  ) {
    throw new Error(`Invalid --${name} value: ${raw}`);
  }
  return val;
}

export function parseNumberFlag(
  raw: string | undefined,
  name: string,
  opts: {fallback?: number; min?: number; max?: number} = {}
): number | undefined {
  if (raw === undefined) return opts.fallback;
  const trimmed = raw.trim();
  const val = Number(trimmed);
  if (
    !trimmed ||
    !Number.isFinite(val) ||
    (opts.min !== undefined && val < opts.min) ||
    (opts.max !== undefined && val > opts.max)
  ) {
    throw new Error(`Invalid --${name} value: ${raw}`);
  }
  return val;
}
