import type * as db from '../../db';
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

export function hasOpenTeamSheets(format: string, rules: readonly string[]): boolean {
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

export function formatRelativeTime(nowSeconds: number, completedAt: number): string {
  const diff = Math.max(0, nowSeconds - completedAt);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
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

export function invertCategory(
  cat: db.RecentMatchView['category']
): db.RecentMatchView['category'] {
  if (cat === 'WW') return 'LL';
  if (cat === 'LL') return 'WW';
  if (cat === 'WT') return 'LT';
  if (cat === 'TW') return 'TL';
  if (cat === 'TL') return 'TW';
  if (cat === 'LT') return 'WT';
  if (cat === 'WL') return 'LW';
  if (cat === 'LW') return 'WL';
  return 'TT';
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

export function renderMatchOutcomeDisplay(cat: db.RecentMatchView['category']): {
  p1Win: boolean;
  p2Win: boolean;
  node: Child;
} {
  if (cat === 'WW') return {p1Win: true, p2Win: false, node: <><strong>2</strong>–0</>};
  if (cat === 'WT' || cat === 'TW') {
    return {p1Win: true, p2Win: false, node: <><strong>1.5</strong>–0.5</>};
  }
  if (cat === 'LL') return {p1Win: false, p2Win: true, node: <>0–<strong>2</strong></>};
  if (cat === 'LT' || cat === 'TL') {
    return {p1Win: false, p2Win: true, node: <>0.5–<strong>1.5</strong></>};
  }
  return {p1Win: false, p2Win: false, node: '1–1'};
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

export function formatGamePlayerTelemetryNode(p: GamePlayerTelemetry): Child {
  const meanMillis = Math.round(p.meanTurnMillis ?? 0);
  const bankSeconds = Math.round(p.bankSeconds ?? 0);
  const ramStr = `${Math.round(p.peakRam ?? 0).toLocaleString('en-US')} MiB`;
  const hasInit = p.initMillis !== undefined;
  const hasTp = p.teamPreviewMillis !== undefined;
  const hasCpu = p.cpuCores !== undefined && p.cpuCores > 0;
  const hasGpu = p.gpuPercent !== undefined && Math.round(p.gpuPercent) > 0;
  return (
    <span className='battle-detail-telemetry'>
      <span className='telemetry-group'>
        <span>
          <span className='battle-detail-metric'>{meanMillis} ms/turn</span>
          {(hasInit || hasTp) && (
            <>
              {' '}
              <span className='muted'>
                (
                {hasInit && (
                  <span className='battle-detail-metric'>
                    {Math.round(p.initMillis!)} ms init
                  </span>
                )}
                {hasInit && hasTp && ' · '}
                {hasTp && (
                  <span className='battle-detail-metric'>
                    {Math.round(p.teamPreviewMillis!)} ms preview
                  </span>
                )}
                )
              </span>
            </>
          )}
        </span>
        <span className='battle-detail-metric'>Bank {bankSeconds}s</span>
      </span>
      <span className='telemetry-group'>
        <span className='battle-detail-metric'>RAM {ramStr}</span>
        {hasCpu && (
          <span
            className='battle-detail-metric'
            title='CPU utilization (effective cores)'
          >
            {p.cpuCores!.toFixed(1)} CPU
          </span>
        )}
        {hasGpu && (
          <span
            className='battle-detail-metric'
            title='GPU utilization'
          >
            {Math.round(p.gpuPercent!)}% GPU
          </span>
        )}
      </span>
    </span>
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

// ---------- Browser-Only Shared DOM Helpers ----------

export function readJsonScript<T>(id: string): T | undefined {
  const el = document.getElementById(id);
  if (!el) return undefined;
  try {
    return JSON.parse(el.textContent || '{}') as T;
  } catch {
    return undefined;
  }
}

export function updateTablePager(
  pager: HTMLElement | null | undefined,
  page: number,
  total: number,
  overridePageSize?: number
): {page: number; totalPages: number} {
  if (!pager) return {page: 1, totalPages: 1};
  const pageSize = Number(overridePageSize || pager.dataset.pageSize) || TABLE_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const clamped = Math.min(Math.max(1, page), totalPages);
  const prevBtn = pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
  const nextBtn = pager.querySelector<HTMLButtonElement>('[data-pager-next]');
  const infoEl = pager.querySelector('[data-pager-info]');
  const singular = pager.dataset.singular || 'row';
  const plural = pager.dataset.plural || 'rows';
  pager.classList.toggle('hide', totalPages <= 1);
  if (prevBtn) prevBtn.disabled = clamped <= 1;
  if (nextBtn) nextBtn.disabled = clamped >= totalPages;
  if (infoEl) {
    const word = total === 1 ? singular : plural;
    infoEl.textContent =
      `Page ${clamped} of ${totalPages} (${total.toLocaleString('en-US')} ${word})`;
  }
  return {page: clamped, totalPages};
}

export function bindClientTablePager(
  pager: HTMLElement,
  opts?: {pageSize?: number; getTbody?: () => HTMLElement | null | undefined}
): {apply: (resetPage?: boolean) => void} | undefined {
  const getTbody = opts?.getTbody ?? (() => pager.previousElementSibling?.querySelector('tbody'));
  if (!getTbody()) return undefined;
  const pageSize = opts?.pageSize ?? (Number(pager.dataset.pageSize) || TABLE_PAGE_SIZE);
  const prevBtn = pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
  const nextBtn = pager.querySelector<HTMLButtonElement>('[data-pager-next]');
  let page = 1;
  const apply = (resetPage = false) => {
    if (resetPage) page = 1;
    const tbody = getTbody();
    if (!tbody) return;
    const rows = Array.from(tbody.querySelectorAll('tr')).filter(
      r => !r.classList.contains('diag-replay-row') && !r.classList.contains('battle-detail-row')
    );
    const state = updateTablePager(pager, page, rows.length, pageSize);
    page = state.page;
    const start = (page - 1) * pageSize;
    rows.forEach((row, idx) => {
      const hidden = idx < start || idx >= start + pageSize;
      row.classList.toggle('hide', hidden);
      if (hidden) {
        const next = row.nextElementSibling;
        if (next?.classList.contains('diag-replay-row')) {
          next.remove();
          row.classList.remove('expanded');
          row.setAttribute('aria-expanded', 'false');
        } else if (next?.classList.contains('battle-detail-row')) {
          next.classList.add('hide');
          row.classList.remove('expanded');
          row.setAttribute('aria-expanded', 'false');
        }
      }
    });
  };
  if (!pager.dataset.pagerBound) {
    pager.dataset.pagerBound = '1';
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (page > 1) {
          page--;
          apply();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        page++;
        apply();
      });
    }
  }
  return {apply};
}

export function bindAllClientTablePagers(rootEl: ParentNode = document): void {
  rootEl
    .querySelectorAll<HTMLElement>(
      '.pager[data-table-pager]:not([data-server-pager]):not([data-manual-pager])'
    )
    .forEach(pager => {
      bindClientTablePager(pager);
    });
}

export function escapeAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export async function copyToClipboard(
  text: string,
  fallbackInput?: HTMLInputElement | HTMLTextAreaElement | null
): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  if (fallbackInput) {
    try {
      fallbackInput.select();
      return document.execCommand('copy');
    } catch {}
  }
  return false;
}

export function bindSortableTable(
  table: HTMLTableElement,
  opts?: {
    onSorted?: () => void;
    rowFilter?: (tr: HTMLTableRowElement) => boolean;
    includeDetailSibling?: boolean;
  }
): void {
  let sortCol = -1;
  let sortAsc = false;
  table.querySelectorAll<HTMLTableCellElement>('th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const col = Number(th.dataset.col);
      const isNum = th.dataset.type === 'num';
      const defaultAsc = !isNum || th.dataset.asc === '1';
      sortAsc = sortCol === col ? !sortAsc : defaultAsc;
      sortCol = col;
      const tbody = table.querySelector('tbody');
      if (!tbody) return;
      const allRows = Array.from(tbody.children).filter(
        (el): el is HTMLTableRowElement => el.tagName === 'TR'
      );
      const primaryRows = allRows.filter(tr => {
        if (
          tr.classList.contains('battle-detail-row') ||
          tr.classList.contains('stats-empty-row')
        ) {
          return false;
        }
        return opts?.rowFilter ? opts.rowFilter(tr) : true;
      });
      const detailByRow = new Map<HTMLTableRowElement, HTMLTableRowElement>();
      if (opts?.includeDetailSibling) {
        for (const tr of primaryRows) {
          const next = tr.nextElementSibling;
          if (next instanceof HTMLTableRowElement && next.classList.contains('battle-detail-row')) {
            detailByRow.set(tr, next);
          }
        }
      }
      primaryRows.sort((a, b) => {
        const aCell = a.children[col] as HTMLElement | undefined;
        const bCell = b.children[col] as HTMLElement | undefined;
        const av = aCell?.dataset.val ?? '';
        const bv = bCell?.dataset.val ?? '';
        if (isNum) {
          const na = av === '' ? (sortAsc ? 1e9 : -1e9) : Number(av);
          const nb = bv === '' ? (sortAsc ? 1e9 : -1e9) : Number(bv);
          return (na - nb) * (sortAsc ? 1 : -1);
        }
        return av.localeCompare(bv) * (sortAsc ? 1 : -1);
      });
      const emptyRow = tbody.querySelector('tr.stats-empty-row');
      for (const tr of primaryRows) {
        tbody.appendChild(tr);
        const detail = detailByRow.get(tr);
        if (detail) tbody.appendChild(detail);
      }
      if (emptyRow) tbody.appendChild(emptyRow);
      opts?.onSorted?.();
    });
  });
}

export function installMinispriteFallback(): void {
  const win = window as unknown as {__pkmnMinispriteFallback?: boolean};
  if (win.__pkmnMinispriteFallback) return;
  win.__pkmnMinispriteFallback = true;
  const applyFallback = () => {
    document.documentElement.classList.add('sprites-offline');
  };
  const probe = new Image();
  let settled = false;
  probe.onload = () => {
    settled = true;
  };
  probe.onerror = () => {
    settled = true;
    applyFallback();
  };
  probe.src = POKEMON_ICONS_URL;
  setTimeout(() => {
    if (!settled) applyFallback();
  }, 4000);
}

const HP_PCT_KEY = 'pkmn-live-hp-percent';

export function initHpPercentToggle(): void {
  const syncAria = (show: boolean) => {
    const val = show ? 'true' : 'false';
    for (const el of document.querySelectorAll('.hp-orbs')) {
      el.setAttribute('aria-pressed', val);
    }
  };
  const setShow = (show: boolean) => {
    document.documentElement.classList.toggle('show-hp-pct', show);
    syncAria(show);
    try {
      if (show) localStorage.setItem(HP_PCT_KEY, '1');
      else localStorage.removeItem(HP_PCT_KEY);
    } catch {}
  };
  let showHp = false;
  try {
    showHp = localStorage.getItem(HP_PCT_KEY) === '1';
  } catch {}
  document.documentElement.classList.toggle('show-hp-pct', showHp);
  syncAria(showHp);
  const win = window as unknown as {__pkmnHpOrbClick?: boolean};
  if (!win.__pkmnHpOrbClick) {
    win.__pkmnHpOrbClick = true;
    document.addEventListener('click', ev => {
      const t = ev.target as HTMLElement | null;
      if (t?.closest?.('.hp-orbs')) {
        setShow(!document.documentElement.classList.contains('show-hp-pct'));
      }
    });
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const t = ev.target as HTMLElement | null;
      if (t?.closest?.('.hp-orbs')) {
        ev.preventDefault();
        setShow(!document.documentElement.classList.contains('show-hp-pct'));
      }
    });
  }
}

export async function postJson<T extends Record<string, unknown> = Record<string, unknown>>(
  url: string,
  body?: Record<string, unknown>
): Promise<T> {
  const headers: Record<string, string> = {Accept: 'application/json'};
  const init: RequestInit = {method: 'POST', headers};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({})) as T & {error?: string};
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `Request failed (${res.status})`);
  }
  return data;
}

export function refreshRelativeTimestamps(
  rootEl: ParentNode | null | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
): void {
  if (!rootEl) return;
  rootEl.querySelectorAll('td[data-ts]').forEach(td => {
    const ts = Number(td.getAttribute('data-ts'));
    if (Number.isFinite(ts) && ts > 0) td.textContent = formatRelativeTime(nowSeconds, ts);
  });
}

export function bindExpandableRows(
  container: EventTarget | null | undefined,
  opts: {
    rowSelector: string;
    ignoreSelector?: string;
    requireExactKeyTarget?: boolean;
    onToggle: (row: HTMLTableRowElement) => void;
  }
): void {
  if (!container) return;
  const ignoreSelector = opts.ignoreSelector ?? 'a, button, input, label, .hp-orbs';
  container.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    if (!target || target.closest(ignoreSelector)) return;
    const row = target.closest<HTMLTableRowElement>(opts.rowSelector);
    if (row) opts.onToggle(row);
  });
  container.addEventListener('keydown', ev => {
    const keyEv = ev as KeyboardEvent;
    if (keyEv.key !== 'Enter' && keyEv.key !== ' ') return;
    const target = keyEv.target as Element | null;
    if (!target) return;
    if (opts.requireExactKeyTarget) {
      if (!target.matches(opts.rowSelector)) return;
      keyEv.preventDefault();
      opts.onToggle(target as HTMLTableRowElement);
      return;
    }
    if (target.closest(ignoreSelector)) return;
    const row = target.closest<HTMLTableRowElement>(opts.rowSelector);
    if (!row) return;
    keyEv.preventDefault();
    opts.onToggle(row);
  });
}

export const ARENA_RESTART_BANNER_TEXT =
  'Arena is paused — match scheduling will resume shortly';

export function onJsonEvent<T>(
  es: EventSource,
  eventName: string,
  handler: (data: T) => void
): void {
  es.addEventListener(eventName, ev => {
    try {
      handler(JSON.parse((ev as MessageEvent<string>).data) as T);
    } catch {}
  });
}

export function connectVisibilitySse(
  url: string,
  bind: (es: EventSource) => void
): void {
  if (typeof EventSource === 'undefined') return;
  let es: EventSource | undefined;
  const close = () => {
    if (!es) return;
    es.close();
    es = undefined;
  };
  const open = () => {
    if (es || document.hidden) return;
    es = new EventSource(url);
    bind(es);
  };
  open();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) close();
    else open();
  });
  window.addEventListener('pagehide', close);
  window.addEventListener('pageshow', ev => {
    if (ev.persisted && !document.hidden) open();
  });
}

export function syncTopbarBanner(opts: {
  stale?: boolean;
  restarting?: boolean;
  runningTournament?: {id: string; name: string; href: string};
}): void {
  const existing = document.getElementById('topbar');
  const isManaged = (el: HTMLElement | null): boolean => Boolean(
    el && (
      el.classList.contains('restarting') ||
      el.querySelector('a[href^="/arena/tournaments/"]')
    )
  );
  if (existing && !isManaged(existing)) return;

  const tour = opts.runningTournament;
  const showRestart = !tour && Boolean(opts.restarting && !opts.stale);
  if (!tour && !showRestart) {
    existing?.remove();
    return;
  }

  let bar = existing;
  if (!bar) {
    const hdr = document.querySelector('header');
    if (!hdr) return;
    bar = document.createElement('div');
    bar.id = 'topbar';
    hdr.insertBefore(bar, hdr.firstChild);
  }
  if (tour) {
    bar.className = '';
    const link = document.createElement('a');
    link.href = tour.href;
    link.className = 'subtle';
    const badge = document.createElement('span');
    badge.textContent = '\u25cf LIVE';
    link.append(badge, ` ${tour.name}`);
    bar.replaceChildren(link);
  } else {
    bar.className = 'restarting';
    bar.textContent = ARENA_RESTART_BANNER_TEXT;
  }
}

const ARROW_NAV_IGNORE_SELECTOR =
  'input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"]';
const ARROW_NAV_OVERLAY_SELECTOR =
  'details#site-menu[open], dialog[open], [role="listbox"]:not(.hide)';
const ARROW_NAV_HIDDEN_SELECTOR = '.hide, [hidden], details:not([open])';

export function bindHorizontalArrowNav(
  target: Element | null | undefined | (() => Element | null | undefined)
): void {
  if (!target) return;
  if (typeof target !== 'function') {
    if (target.hasAttribute('data-arrow-nav')) return;
    target.setAttribute('data-arrow-nav', '1');
  }
  const resolveNav = typeof target === 'function' ? target : () => target;
  document.addEventListener('keydown', ev => {
    if (
      ev.defaultPrevented ||
      ev.isComposing ||
      ev.metaKey ||
      ev.ctrlKey ||
      ev.altKey ||
      ev.shiftKey
    ) {
      return;
    }
    const delta = ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0;
    if (delta === 0) return;

    const nav = resolveNav();
    if (!nav || !nav.isConnected || nav.closest(ARROW_NAV_HIDDEN_SELECTOR)) return;
    if (document.querySelector(ARROW_NAV_OVERLAY_SELECTOR)) return;

    const active = ev.target instanceof Element ? ev.target : document.activeElement;
    const inNavRadio =
      active instanceof HTMLInputElement && active.type === 'radio' && nav.contains(active);
    if (
      !inNavRadio &&
      ((active instanceof HTMLElement && active.isContentEditable) ||
        active?.closest('[contenteditable]:not([contenteditable="false"])') ||
        active?.closest(ARROW_NAV_IGNORE_SELECTOR))
    ) {
      return;
    }

    const radios = Array.from(
      nav.querySelectorAll<HTMLInputElement>('input[type="radio"]:not(:disabled)')
    ).filter(r => !r.closest('.hide, [hidden]'));
    if (radios.length > 0) {
      // Suppress native radio-group arrow wrap-around even when clamped at the ends.
      if (inNavRadio) ev.preventDefault();
      if (radios.length < 2) return;
      const idx = radios.findIndex(r => r.checked);
      if (idx === -1) return;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= radios.length) return;
      ev.preventDefault();
      const next = radios[nextIdx];
      next.checked = true;
      if (inNavRadio) next.focus({preventScroll: true});
      next.dispatchEvent(new Event('change', {bubbles: true}));
      if (inNavRadio && !next.isConnected) {
        resolveNav()?.querySelector<HTMLInputElement>('input[type="radio"]:checked')
          ?.focus({preventScroll: true});
      }
      return;
    }

    const links = Array.from(
      nav.querySelectorAll<HTMLAnchorElement>('a[href]:not([aria-disabled="true"])')
    ).filter(a => !a.closest('.hide, [hidden]'));
    if (links.length < 2) return;
    const idx = links.findIndex(a => a.getAttribute('aria-current') === 'page');
    if (idx === -1) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= links.length) return;
    ev.preventDefault();
    window.location.href = links[nextIdx].href;
  });
}
