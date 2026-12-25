import type * as arena from '../../server/arena';
import type * as ratings from '../../server/ratings';
import {Child} from '../dom';

// Pure isomorphic formatting, timer, and shared TSX primitives used identically by Node SSR and
// esbuild-bundled browser scripts. Keep zero Node-only imports in `static/ui/*`.

export const STARTING_BANK_SECONDS = 150;
export const STARTING_GRACE_SECONDS = 60;
export const MAX_TURN_SECONDS = 150;
export const MID_TURN_INCREMENT_SECONDS = 5;
export const SINGLES_INCREMENT_SECONDS = 10;
export const DOUBLES_INCREMENT_SECONDS = 25;
export const VGC_STARTING_BANK_SECONDS = 420;
export const VGC_GRACE_SECONDS = 90;
export const VGC_MAX_TURN_SECONDS = 55;
export const VGC_MAX_FIRST_TURN_SECONDS = 90;

export interface TimerSettings {
  startingSeconds: number;
  graceSeconds: number;
  addPerTurnSeconds: number;
  midTurnIncrementSeconds: number;
  maxPerTurnSeconds: number;
  maxFirstTurnSeconds: number;
  timeoutAutoChoose: boolean;
  accelerate: boolean;
}

export const FORMAT_TITLES: Record<string, string> = {
  gen1ou: '[Gen 1] OU',
  gen3ou: '[Gen 3] OU',
  gen9ou: '[Gen 9] OU',
  gen9randombattle: '[Gen 9] Random Battle',
  gen9championsvgc2026regmc: '[Gen 9 Champions] VGC 2026 Reg M-C',
  gen9championsvgc2026regmcbo3: '[Gen 9 Champions] VGC 2026 Reg M-C (Bo3)',
  gen9championsvgc2026regmd: '[Gen 9 Champions] VGC 2026 Reg M-D',
  gen9championsvgc2026regmdbo3: '[Gen 9 Champions] VGC 2026 Reg M-D (Bo3)',
};

export const TABLE_PAGE_SIZE = 25;

export const toID = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

export function formatShortHardware(raw: string): string {
  const m = /^GCP\s+[a-z0-9-]+\s*\((.+)\)$/i.exec(raw.trim());
  if (!m) return raw;
  return m[1]
    .replace(/\s*\/\s*agent\s*$/i, '')
    .replace(/\bVRAM\b/gi, '')
    .replace(/\s*\+\s*/g, ' · ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function timerSettingsForFormat(format: string, rules?: readonly string[]): TimerSettings {
  const [baseFormat, inlineRules] = format.split('@@@');
  const allRules = [
    ...(inlineRules ? inlineRules.split(',') : []),
    ...(rules ?? []),
  ];
  let explicitVgcTimer: boolean | undefined;
  for (const rawRule of allRules) {
    const trimmed = rawRule.trim();
    if (!trimmed) continue;
    const negated = trimmed.startsWith('!');
    if (toID(trimmed) === 'vgctimer') explicitVgcTimer = !negated;
  }
  const baseId = toID(baseFormat);
  const isVgc = explicitVgcTimer ?? (baseId.includes('vgc') || baseId.includes('bss'));
  if (isVgc) {
    return {
      startingSeconds: VGC_STARTING_BANK_SECONDS,
      graceSeconds: VGC_GRACE_SECONDS,
      addPerTurnSeconds: 0,
      midTurnIncrementSeconds: 0,
      maxPerTurnSeconds: VGC_MAX_TURN_SECONDS,
      maxFirstTurnSeconds: VGC_MAX_FIRST_TURN_SECONDS,
      timeoutAutoChoose: true,
      accelerate: false,
    };
  }
  const addPerTurnSeconds = baseId.includes('doubles') || baseId.includes('vgc')
    ? DOUBLES_INCREMENT_SECONDS
    : SINGLES_INCREMENT_SECONDS;
  return {
    startingSeconds: STARTING_BANK_SECONDS,
    graceSeconds: STARTING_GRACE_SECONDS,
    addPerTurnSeconds,
    midTurnIncrementSeconds: MID_TURN_INCREMENT_SECONDS,
    maxPerTurnSeconds: MAX_TURN_SECONDS,
    maxFirstTurnSeconds: MAX_TURN_SECONDS,
    timeoutAutoChoose: false,
    accelerate: true,
  };
}

export function getFormatBestOf(
  format: string,
  rulesOrJson: readonly string[] | string = []
): number {
  const [baseFormat, inlineRaw] = format.split('@@@');
  const baseMatch = /bo(\d+)$/.exec(toID(baseFormat));
  if (baseMatch) {
    const n = Number(baseMatch[1]);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  const inlineRules = inlineRaw ? inlineRaw.split(',') : [];
  let rules: readonly string[] = [];
  if (typeof rulesOrJson === 'string') {
    try {
      const parsed = JSON.parse(rulesOrJson) as unknown;
      if (Array.isArray(parsed)) rules = parsed.map(String);
    } catch {}
  } else {
    rules = rulesOrJson;
  }
  for (const r of [...inlineRules, ...rules]) {
    if (r.trim().startsWith('!')) continue;
    const m = /^(?:bestof|bo)(\d+)$/.exec(toID(r));
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return 1;
}

export function hasOpenTeamSheets(format: string, rules: readonly string[] = []): boolean {
  const [baseFormat, inlineRaw] = format.split('@@@');
  const allRules = [
    ...(inlineRaw ? inlineRaw.split(',') : []),
    ...rules,
  ];
  const baseId = toID(baseFormat);
  // Built-in VGC Bo3 formats (e.g. `gen9championsvgc2026regmdbo3`) include Force Open Team Sheets.
  let ots = baseId.includes('vgc') && /bo\d+$/.test(baseId);
  for (const rawRule of allRules) {
    const trimmed = rawRule.trim();
    if (!trimmed) continue;
    const negated = trimmed.startsWith('!');
    const id = toID(trimmed);
    if (id === 'openteamsheets' || id === 'forceopenteamsheets') {
      ots = !negated;
    }
  }
  return ots;
}

export function formatTimerLabel(timer: TimerSettings): string {
  return timer.addPerTurnSeconds > 0
    ? `${timer.startingSeconds}s bank (+${timer.addPerTurnSeconds}s/turn)`
    : `${timer.startingSeconds}s Your Time (${timer.maxFirstTurnSeconds}s Team Preview, ` +
      `${timer.maxPerTurnSeconds}s Move Time)`;
}

export interface ParsedPoolTeamLabel {
  knownTo?: 'P1' | 'P2';
  hash?: string;
}

export function parsePoolTeamLabel(label: string | undefined): ParsedPoolTeamLabel {
  if (!label) return {};
  if (label === 'P1' || label === 'P2') return {knownTo: label};
  if (label.startsWith('P1:')) return {knownTo: 'P1', hash: label.slice(3) || undefined};
  if (label.startsWith('P2:')) return {knownTo: 'P2', hash: label.slice(3) || undefined};
  return {hash: label};
}

export function formatUtcDate(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

export function formatUtcDateTime(epochSeconds: number): string {
  const iso = new Date(epochSeconds * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function formatUtcTimestamp(epochSeconds: number): string {
  const iso = new Date(epochSeconds * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

export type TimeFormat = 'date' | 'datetime' | 'timestamp';

export function formatUtc(epochSeconds: number, format: TimeFormat = 'timestamp'): string {
  if (format === 'date') return formatUtcDate(epochSeconds);
  if (format === 'datetime') return formatUtcDateTime(epochSeconds);
  return formatUtcTimestamp(epochSeconds);
}

export interface PkmnTimeApi {
  date: (epochSeconds: number) => string;
  dateTime: (epochSeconds: number) => string;
  timestamp: (epochSeconds: number) => string;
  text: (str: string) => string;
  localize: (root?: Element | Document) => void;
}

export function getPkmnTime(): PkmnTimeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as {pkmnTime?: PkmnTimeApi}).pkmnTime;
}

export function formatDisplayTime(epochSeconds: number, format: TimeFormat = 'timestamp'): string {
  const pt = getPkmnTime();
  if (pt) {
    if (format === 'date') return pt.date(epochSeconds);
    if (format === 'datetime') return pt.dateTime(epochSeconds);
    return pt.timestamp(epochSeconds);
  }
  return formatUtc(epochSeconds, format);
}

export function formatElapsedSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${String(rem).padStart(2, '0')}s`;
  return `${rem}s`;
}

export const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export function formatShortDay(dayUtc: string): string {
  const parts = dayUtc.split('-');
  if (parts.length !== 3) return dayUtc;
  const m = SHORT_MONTHS[Number(parts[1]) - 1];
  const d = Number(parts[2]);
  return m && Number.isFinite(d) ? `${m} ${d}` : dayUtc;
}

export function formatAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function formatRelativeTime(nowSeconds: number, completedAt: number): string {
  return `${formatAge(nowSeconds - completedAt)} ago`;
}

const GH_RELEASE_ASSET_API_RE =
  /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/;
const ARCHIVE_EXT_RE = /\.(?:tar\.gz|tgz|tar\.xz|txz|tar\.zst|tzst)$/;
const OCI_DIGEST_SUFFIX_RE = /@sha256:([0-9a-fA-F]{64})$/;

export function detectPackageFormat(url: string): 'bundle' | 'oci' | undefined {
  const trimmed = (url || '').trim();
  if (!trimmed) return undefined;
  const clean = trimmed.split(/[?#]/)[0].toLowerCase();
  if (ARCHIVE_EXT_RE.test(clean) || GH_RELEASE_ASSET_API_RE.test(clean)) {
    return 'bundle';
  }
  if (!clean.startsWith('http://') && !clean.startsWith('https://') && clean.includes('/')) {
    return 'oci';
  }
  return undefined;
}

export function extractOciSha256(url: string): string | undefined {
  const m = OCI_DIGEST_SUFFIX_RE.exec((url || '').trim());
  return m ? m[1].toLowerCase() : undefined;
}

export function formatHours(seconds: number): string {
  const hrs = seconds / 3600;
  if (hrs < 0.05) return `${Math.max(0, Math.round(seconds / 60))}m`;
  if (hrs < 10) return `${hrs.toFixed(1)}h`;
  return `${Math.round(hrs).toLocaleString('en-US')}h`;
}

export function formatSignedBrier(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  if (rounded === 0) return '0.000';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(3)}`;
}

export function formatMillinats(nats: number): string {
  return (nats * 1000).toFixed(1);
}

export interface LocalizedTitleAttrs {
  title: string;
  'data-title-tmpl'?: string;
  'data-title-epochs'?: string;
}

export type LocalizedTitlePart =
  string |
  {prefix?: string; epoch: number; suffix?: string; format?: TimeFormat};

export function localizedTitle(
  parts: readonly LocalizedTitlePart[],
  separator = ' · '
): LocalizedTitleAttrs | Record<string, never> {
  if (parts.length === 0) return {};
  const fallback: string[] = [];
  const tmpl: string[] = [];
  const epochs: number[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      fallback.push(part);
      tmpl.push(part);
    } else {
      const idx = epochs.length;
      const fmt = part.format ?? 'timestamp';
      epochs.push(part.epoch);
      const pre = part.prefix ?? '';
      const suf = part.suffix ?? '';
      const token = fmt === 'timestamp' ? `{${idx}}` : `{${idx}:${fmt}}`;
      fallback.push(`${pre}${formatDisplayTime(part.epoch, fmt)}${suf}`);
      tmpl.push(`${pre}${token}${suf}`);
    }
  }
  if (epochs.length === 0 || getPkmnTime()) return {title: fallback.join(separator)};
  return {
    title: fallback.join(separator),
    'data-title-tmpl': tmpl.join(separator),
    'data-title-epochs': epochs.join(','),
  };
}

const UTC_TEXT_RE = /\b(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? UTC\b/g;

export function parseUtcTextParts(text: string): LocalizedTitlePart[] {
  UTC_TEXT_RE.lastIndex = 0;
  let m = UTC_TEXT_RE.exec(text);
  if (!m) return [text];
  const parts: LocalizedTitlePart[] = [];
  let cursor = 0;
  while (m) {
    const prefix = text.slice(cursor, m.index);
    const epoch = Math.floor(Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      m[6] ? Number(m[6]) : 0
    ) / 1000);
    parts.push({prefix, epoch, format: m[6] ? 'timestamp' : 'datetime'});
    cursor = m.index + m[0].length;
    m = UTC_TEXT_RE.exec(text);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function localizedTitleFromText(text: string): LocalizedTitleAttrs {
  const parts = parseUtcTextParts(text);
  if (parts.length === 1 && typeof parts[0] === 'string') return {title: text};
  return localizedTitle(parts, '') as LocalizedTitleAttrs;
}

export interface TimeProps {
  epoch: number;
  format?: TimeFormat;
  className?: string;
  title?: readonly LocalizedTitlePart[];
}

export const Time = (opts: TimeProps) => {
  const fmt = opts.format ?? 'timestamp';
  const titleParts = opts.title ?? (fmt === 'date' ? [{epoch: opts.epoch}] : undefined);
  const titleAttrs = titleParts ? localizedTitle(titleParts) : {};
  return (
    <time
      datetime={new Date(opts.epoch * 1000).toISOString()}
      data-epoch={String(opts.epoch)}
      data-fmt={fmt === 'timestamp' ? undefined : fmt}
      className={opts.className}
      {...titleAttrs}
    >
      {formatDisplayTime(opts.epoch, fmt)}
    </time>
  );
};

export function heatmapClass(scorePct: number): string {
  if (scorePct > 80) return 'hm-w4';
  if (scorePct > 70) return 'hm-w3';
  if (scorePct > 60) return 'hm-w2';
  if (scorePct > 50) return 'hm-w1';
  if (scorePct < 20) return 'hm-l4';
  if (scorePct < 30) return 'hm-l3';
  if (scorePct < 40) return 'hm-l2';
  if (scorePct < 50) return 'hm-l1';
  return '';
}

export function invertCategory(cat: string): string {
  let out = '';
  for (const ch of cat) {
    out += ch === 'W' ? 'L' : ch === 'L' ? 'W' : ch;
  }
  return out;
}

export function scoreFromCategory(
  cat: string
): {p1Score: number; p2Score: number; outcome: 'W' | 'L' | 'T'} {
  let p1Score = 0;
  for (const ch of cat) {
    if (ch === 'W') p1Score += 1;
    else if (ch === 'T') p1Score += 0.5;
  }
  const p2Score = cat.length - p1Score;
  const outcome = p1Score > p2Score ? 'W' : p2Score > p1Score ? 'L' : 'T';
  return {p1Score, p2Score, outcome};
}

export function formatScoreValue(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export type AgentHrefResolver = (
  slug: string,
  name: string,
  ladderHash?: string,
  version?: string
) => string | undefined;

export function makeMapHrefResolver(
  agentLinks: Readonly<Record<string, string>>
): AgentHrefResolver {
  return (slug, _name, ladderHash, version) => {
    if (!slug) return undefined;
    const base = Object.prototype.hasOwnProperty.call(agentLinks, slug)
      ? agentLinks[slug]
      : `/projects/${encodeURIComponent(slug)}/`;
    if (!base || base.includes('#')) return base || undefined;
    const query = version && !base.includes('?') ? `?v=${encodeURIComponent(version)}` : '';
    const hash = ladderHash ? `#${encodeURIComponent(ladderHash.toLowerCase())}` : '';
    return `${base}${query}${hash}`;
  };
}

export function renderAgentLink(
  name: string,
  href: string | undefined,
  bold: boolean
): Child {
  const inner = bold ? <strong>{name}</strong> : name;
  return href ? <a href={href} className='subtle'>{inner}</a> : inner;
}

export function renderEloDeltaNode(
  p: {eloBefore?: number; eloAfter?: number}
): Child {
  if (p.eloBefore === undefined || p.eloAfter === undefined) return '';
  const d = p.eloAfter - p.eloBefore;
  if (d === 0) return '';
  const tip = `${p.eloBefore} \u2192 ${p.eloAfter}`;
  return d > 0
    ? <>{' '}<span className='elo-delta yes' title={tip}>+{d}</span></>
    : <>{' '}<span className='elo-delta no' title={tip}>{d}</span></>;
}

export interface SideDisplayLabel {
  name: string;
  version?: string;
}

export function sideDisplayLabels(
  p1: {name: string; version?: string},
  p2: {name: string; version?: string}
): {p1: SideDisplayLabel; p2: SideDisplayLabel} {
  const civilWar = Boolean(
    p1.name === p2.name && p1.version && p2.version && p1.version !== p2.version
  );
  return {
    p1: civilWar ? {name: p1.name, version: p1.version} : {name: p1.name},
    p2: civilWar ? {name: p2.name, version: p2.version} : {name: p2.name},
  };
}

export function sideLabelText(side: SideDisplayLabel): string {
  return side.version ? `${side.name} ${side.version}` : side.name;
}

export function renderSideLabelNode(side: SideDisplayLabel, bold: boolean): Child {
  const nameNode = bold ? <strong>{side.name}</strong> : side.name;
  return side.version
    ? <>{nameNode} <code className='muted'>{side.version}</code></>
    : nameNode;
}

export function renderPokemonOrbsNode(
  pokemon: readonly arena.PokemonHealth[] | undefined
): Child {
  if (!pokemon || pokemon.length === 0) return undefined;
  return (
    <span
      className='hp-orbs'
      role='button'
      tabIndex={0}
      aria-pressed='false'
      aria-label='Toggle Pokémon HP percentages'
    >
      {pokemon.map(m => {
        const pct = Math.max(0, Math.min(100, Math.round(Number(m.percent) || 0)));
        const color =
          m.color === 'yellow' || m.color === 'red' || m.color === 'fainted'
            ? m.color
            : 'green';
        const tip = `${pct}%`;
        return (
          <span className='hp-orb-item'>
            <span className={`hp-orb ${color}`} title={tip} role='img' aria-label={tip}>
              {'\u25cf'}
            </span>
            <span className='hp-pct' aria-hidden='true'>{tip}</span>
          </span>
        );
      })}
    </span>
  );
}

export function renderMatchOutcomeDisplay(cat: string): {
  p1Win: boolean;
  p2Win: boolean;
  node: Child;
} {
  const {p1Score, p2Score, outcome} = scoreFromCategory(cat);
  const s1 = formatScoreValue(p1Score);
  const s2 = formatScoreValue(p2Score);
  if (outcome === 'W') {
    return {p1Win: true, p2Win: false, node: <><strong>{s1}</strong>–{s2}</>};
  }
  if (outcome === 'L') {
    return {p1Win: false, p2Win: true, node: <>{s1}–<strong>{s2}</strong></>};
  }
  return {p1Win: false, p2Win: false, node: `${s1}–${s2}`};
}

export function isAbnormalEndReason(reason: string): boolean {
  const norm = reason.trim().toLowerCase();
  return Boolean(norm) &&
    norm !== 'normal' &&
    norm !== 'win' &&
    norm !== 'tie' &&
    norm !== 'turn-limit' &&
    !/^tie-\d+-turns$/.test(norm);
}

export function formatEndReasonNode(reason: string): {
  node: Child;
  label: string;
  abnormal: boolean;
  show: boolean;
} {
  const norm = reason.trim().toLowerCase();
  if (!norm || norm === 'normal' || norm === 'win') {
    return {
      node: <span className='muted'>Normal</span>,
      label: 'Normal',
      abnormal: false,
      show: false,
    };
  }
  if (norm === 'tie') {
    return {
      node: <span className='muted'>Tie</span>,
      label: 'Tie',
      abnormal: false,
      show: false,
    };
  }
  if (norm === 'turn-limit' || /^tie-\d+-turns$/.test(norm)) {
    return {
      node: <span className='muted'>Turn limit</span>,
      label: 'Turn limit',
      abnormal: false,
      show: true,
    };
  }
  if (norm === 'timeout') {
    return {
      node: <span className='no'>Timeout</span>,
      label: 'Timeout',
      abnormal: true,
      show: true,
    };
  }
  if (norm === 'crash') {
    return {
      node: <span className='no'>Crash</span>,
      label: 'Crash',
      abnormal: true,
      show: true,
    };
  }
  if (norm === 'oom') {
    return {
      node: <span className='no'>OOM</span>,
      label: 'OOM',
      abnormal: true,
      show: true,
    };
  }
  if (norm === 'invalid-choice') {
    return {
      node: <span className='no'>3{'\u00d7'} Invalid Choice</span>,
      label: '3x Invalid Choice',
      abnormal: true,
      show: true,
    };
  }
  return {
    node: <span className='no'>{reason}</span>,
    label: reason,
    abnormal: true,
    show: true,
  };
}

export function formatPoolTeamCode(
  label: string | undefined,
  author: string | undefined,
  p1Name: string,
  p2Name: string,
  redactedClassName?: string,
  swapped?: boolean
): Child {
  if (!label) return undefined;
  const {knownTo, hash} = parsePoolTeamLabel(label);
  const seatKnown = knownTo
    ? (swapped ? (knownTo === 'P1' ? 'P2' : 'P1') : knownTo)
    : undefined;
  let tip: string;
  if (knownTo && seatKnown) {
    const ownerName = knownTo === 'P1' ? p1Name : p2Name;
    const otherName = knownTo === 'P1' ? p2Name : p1Name;
    tip = `Known to ${seatKnown} (${ownerName}) — drawn from ${ownerName}'s submitted ` +
      `seasonal pool (unknown to ${otherName})`;
  } else if (author) {
    tip = `Submitted by ${author} — unknown to both players`;
  } else {
    tip = 'Unknown to both players — drawn from a third-party competitor seasonal pool';
  }
  if (!hash) {
    if (!seatKnown) return undefined;
    return (
      <span className={redactedClassName} title={tip}>{`Team: ${seatKnown} Known`}</span>
    );
  }
  return (
    <span title={tip}>
      Team: {author ? `${author} ` : undefined}<code>{hash}</code>
    </span>
  );
}

export function formatGameWinnerNode(
  outcome: 'W' | 'L' | 'T',
  p1Side: SideDisplayLabel,
  p2Side: SideDisplayLabel,
  perspectiveSlot?: 'p1' | 'p2'
): Child {
  const winner = outcome === 'W' ? p1Side : outcome === 'L' ? p2Side : undefined;
  if (!winner) return <span className='muted'>Tie</span>;
  const winnerSlot = outcome === 'W' ? 'p1' : 'p2';
  const cls = perspectiveSlot && winnerSlot !== perspectiveSlot ? 'no' : 'yes';
  return (
    <>
      <span className={cls}>{winner.name}</span>
      {winner.version ? <> <code className='muted'>{winner.version}</code></> : undefined} won
    </>
  );
}

export interface GamePlayerTelemetry {
  meanTurnMillis?: number;
  bankSeconds?: number;
  peakRam?: number;
  cpuCores?: number;
  gpuPercent?: number;
  initMillis?: number;
  teamPreviewMillis?: number;
}

export function formatGamePlayerTelemetryNode(
  p: GamePlayerTelemetry,
  opts?: {
    className?: string;
    metricClass?: string;
    labelSeparator?: string;
    ramTitle?: string;
    suffix?: Child;
  }
): Child {
  const meanMillis = Math.round(p.meanTurnMillis ?? 0);
  const bankSeconds = Math.round(p.bankSeconds ?? 0);
  const ramStr = `${Math.round(p.peakRam ?? 0).toLocaleString('en-US')} MiB`;
  const hasInit = p.initMillis !== undefined && Math.round(p.initMillis) > 0;
  const hasTp = p.teamPreviewMillis !== undefined;
  const hasCpu = p.cpuCores !== undefined && p.cpuCores > 0;
  const hasGpu = p.gpuPercent !== undefined && Math.round(p.gpuPercent) > 0;
  const metricClass = opts?.metricClass === undefined ? 'battle-detail-metric' : opts.metricClass;
  const sep = opts?.labelSeparator ?? ' ';
  const Tag = opts?.className === 'live-g1-telemetry' ? 'div' : 'span';
  return (
    <Tag className={opts?.className ?? 'battle-detail-telemetry'}>
      <span className='telemetry-group'>
        <span>
          {metricClass ? (
            <span className={metricClass}>{meanMillis} ms/turn</span>
          ) : (
            <>{meanMillis} ms/turn</>
          )}
          {(hasInit || hasTp) && (
            <>
              {' '}
              <span className='muted'>
                (
                {hasInit && (
                  metricClass
                    ? <span className={metricClass}>{Math.round(p.initMillis!)} ms init</span>
                    : <>{Math.round(p.initMillis!)} ms init</>
                )}
                {hasInit && hasTp && ' · '}
                {hasTp && (
                  metricClass
                    ? (
                      <span className={metricClass}>
                        {Math.round(p.teamPreviewMillis!)} ms preview
                      </span>
                    )
                    : <>{Math.round(p.teamPreviewMillis!)} ms preview</>
                )}
                )
              </span>
            </>
          )}
        </span>
        <span className={metricClass || undefined}>Bank{sep}{bankSeconds}s</span>
      </span>
      <span className='telemetry-group'>
        <span className={metricClass || undefined} title={opts?.ramTitle}>
          RAM{sep}{ramStr}
        </span>
        {hasCpu && (
          <span
            className={metricClass || undefined}
            title='CPU utilization (effective cores)'
          >
            {p.cpuCores!.toFixed(1)} CPU
          </span>
        )}
        {hasGpu && (
          <span
            className={metricClass || undefined}
            title='GPU utilization'
          >
            {Math.round(p.gpuPercent!)}% GPU
          </span>
        )}
      </span>
      {opts?.suffix}
    </Tag>
  );
}

export function renderPickFactors(
  pick: ratings.MatchPickBreakdown,
  opts?: {showAging?: boolean}
): Child {
  const showAging = (opts?.showAging ?? true) && pick.ladderWeight === undefined;
  const score = showAging ? pick.score : pick.score / Math.max(1e-9, pick.aging);
  return (
    <span className='pick-factors'>
      <span className='c-info' title='Expected Shannon information gain (millinats)'>
        I<span className='pf-full'>nfo</span> {formatMillinats(pick.info)}
      </span>{' × '}
      <span className='c-focus' title='Top-of-ladder focus weight'>
        F<span className='pf-full'>ocus</span> {pick.focus.toFixed(2)}
      </span>{' × '}
      <span className='c-rep' title='Pairwise repeat damper'>
        R<span className='pf-full'>epeat</span> {pick.repeat.toFixed(2)}
      </span>{' × '}
      {showAging && (
        <>
          <span className='c-age' title='Cross-ladder aging multiplier'>
            A<span className='pf-full'>ging</span> {pick.aging.toFixed(2)}
          </span>{' × '}
        </>
      )}
      <span className='c-res' title='Runner SSD cache bonus'>
        C<span className='pf-full'>ache</span> {pick.residency.toFixed(2)}
      </span>
      {' = '}
      <strong>{formatMillinats(score)}</strong>
    </span>
  );
}

export function renderPickReason(
  pick: ratings.MatchPickBreakdown | undefined,
  opts?: {showAging?: boolean}
): Child {
  if (!pick || typeof pick.score !== 'number') return undefined;
  return (
    <div className='live-pick-reason'>
      <span>{renderPickFactors(pick, opts)}</span>
    </div>
  );
}

export function speciesToMinispriteSlug(species: string): string {
  return species
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/♀/g, '-f')
    .replace(/♂/g, '-m')
    .replace(/['’.]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function speciesToMinispriteAbbr(species: string): string {
  return species.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
}

export const POKEMON_ICONS_URL = 'https://play.pokemonshowdown.com/sprites/pokemonicons-sheet.png';

export type MinispriteLookup = (species: string) => {left: number; top: number};

let minispriteLookup: MinispriteLookup | undefined;
const minispriteCoords = new Map<string, readonly [number, number]>();

export function setMinispriteLookup(fn: MinispriteLookup): void {
  minispriteLookup = fn;
}

export function registerMinispriteCoords(
  coords: Readonly<Record<string, readonly [number, number]>> | undefined
): void {
  if (!coords) return;
  for (const [species, pos] of Object.entries(coords)) {
    const id = toID(species);
    if (id && Array.isArray(pos) && pos.length >= 2) {
      minispriteCoords.set(id, [Number(pos[0]) || 0, Number(pos[1]) || 0]);
    }
  }
}

export function parsePackedTeamSpecies(packed: string | undefined): string[] {
  if (!packed) return [];
  const out: string[] = [];
  for (const rawSet of packed.split(']')) {
    const trimmed = rawSet.trim();
    if (!trimmed) continue;
    const fields = trimmed.split('|');
    const species = (fields[1] || fields[0] || '').trim();
    if (species) out.push(species);
  }
  return out;
}

export function renderSpeciesMinispriteNodes(speciesList: readonly string[]): Child[] {
  return speciesList.slice(0, 6).map(sp => {
    const name = sp.trim();
    if (!name) return undefined;
    const abbr = speciesToMinispriteAbbr(name);
    const lookedUp = minispriteLookup?.(name);
    const cached = lookedUp ? undefined : minispriteCoords.get(toID(name));
    const left = lookedUp ? lookedUp.left : (cached ? cached[0] : 0);
    const top = lookedUp ? lookedUp.top : (cached ? cached[1] : 0);
    return (
      <span title={name} data-mon={abbr} role='img' aria-label={name}>
        <i
          className='picon'
          aria-hidden='true'
          style={`background-position:${left}px ${top}px`}
        />
      </span>
    );
  });
}

export function renderSpeciesMinisprites(speciesList: readonly string[]): Child {
  if (speciesList.length === 0) return undefined;
  return <span className='party-minisprites'>{renderSpeciesMinispriteNodes(speciesList)}</span>;
}

export const RANKED_MAX_SE = 30;

export interface TablePagerProps {
  id?: string;
  label: string;
  total: number;
  singular: string;
  plural: string;
  pageSize?: number;
  prevLabel?: string;
  nextLabel?: string;
  server?: boolean;
  manual?: boolean;
}

export const TablePager = (opts: TablePagerProps) => {
  const pageSize = opts.pageSize ?? TABLE_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(opts.total / pageSize));
  const singlePage = totalPages <= 1;
  const word = opts.total === 1 ? opts.singular : opts.plural;
  const info = `Page 1 of ${totalPages} (${opts.total.toLocaleString('en-US')} ${word})`;
  const prevLabel = opts.prevLabel ?? '\u2190 Prev';
  const nextLabel = opts.nextLabel ?? 'Next \u2192';
  return (
    <div
      className={singlePage ? 'pager hide' : 'pager'}
      id={opts.id}
      aria-label={opts.label}
      data-table-pager={true}
      data-server-pager={opts.server ? true : undefined}
      data-manual-pager={opts.manual ? true : undefined}
      data-page-size={pageSize}
      data-singular={opts.singular}
      data-plural={opts.plural}
    >
      <button
        type='button'
        className='pager-btn'
        id={opts.id ? `${opts.id}-prev` : undefined}
        data-pager-prev={true}
        disabled={true}
      >
        {prevLabel}
      </button>
      <span
        className='pager-info muted'
        id={opts.id ? `${opts.id}-info` : undefined}
        data-pager-info={true}
      >
        {info}
      </span>
      <button
        type='button'
        className='pager-btn'
        id={opts.id ? `${opts.id}-next` : undefined}
        data-pager-next={true}
        disabled={singlePage}
      >
        {nextLabel}
      </button>
    </div>
  );
};

export interface PaginatedTableProps {
  id?: string;
  className?: string;
  tbodyId?: string;
  head: Child;
  children?: Child;
  pager: TablePagerProps;
}

export const PaginatedTable = (opts: PaginatedTableProps) => (
  <>
    <div className='table-wrap'>
      <table id={opts.id} className={opts.className}>
        <thead>{opts.head}</thead>
        <tbody id={opts.tbodyId}>{opts.children}</tbody>
      </table>
    </div>
    <TablePager {...opts.pager} />
  </>
);

export const ARENA_RESTART_BANNER_TEXT =
  'Arena is paused — match scheduling will resume shortly';
