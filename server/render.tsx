import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import {Team} from '@pkmn/sets';
import polka from 'polka';
import * as site from 'site';
import * as yaml from 'yaml';

import {
  AVATARS_DIR,
  RANKED_MAX_SE,
  SNAPSHOT_BUCKET_SECONDS,
  isEntryRanked,
  snapshotBucketAt,
} from '../db';
import type * as db from '../db';
import * as build from '../static/build';
import * as projects from '../static/projects';
import * as aiUi from '../static/ui/ai-panel';
import * as battlesUi from '../static/ui/battles';
import * as fmt from '../static/ui/format';
import * as util from '../static/util';
import {getDex, hashTeam} from '../teams';

import * as arena from './arena';
import {bundleClient} from './bundle';
import * as matchmaking from './matchmaking';
import * as profile from './profile';
import * as ratings from './ratings';
import * as stats from './stats';
import * as tournaments from './tournaments';
import type * as wiki from './wiki';

export const PUBLIC_DIR = util.root('public');
export const STATIC_DIR =
  process.env.MOCK === '1' ? util.root('.mock', 'static') : util.root('static');

export const AI_PANEL_STYLE = fs.readFileSync(
  util.root('static', 'style', 'ai-panel.css'),
  'utf8'
);
export const LIVE_PANEL_STYLE = fs.readFileSync(
  util.root('static', 'style', 'live-panel.css'),
  'utf8'
);
export const ARENA_STYLE =
  `${AI_PANEL_STYLE}\n${LIVE_PANEL_STYLE}\n` +
  fs.readFileSync(util.root('static', 'style', 'arena.css'), 'utf8');

const SERIES_COLORS = [
  'var(--hl-symbol)',
  'var(--hl-string)',
  'var(--hl-name)',
  'var(--hl-keyword)',
  'var(--orb-yellow)',
  'var(--hl-literal)',
  'var(--chart-7)',
  'var(--chart-8)',
  'var(--chart-9)',
  'var(--chart-10)',
];

type LadderVersionMode = 'active' | 'best' | 'all';
const LADDER_VERSION_MODES: readonly LadderVersionMode[] = ['active', 'best', 'all'];
const LADDER_VISUAL_LIMIT = SERIES_COLORS.length;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const FORMAT_TITLES = fmt.FORMAT_TITLES;
export const renderAiWinChartHtml = aiUi.renderAiWinChartHtml;
export const renderAiPanelHtml = aiUi.renderAiPanelHtml;
export const formatGamePlayerTelemetryNode = fmt.formatGamePlayerTelemetryNode;
export const liveDisplaySeats = battlesUi.liveDisplaySeats;
export const battleInlineDetailHtml = battlesUi.battleInlineDetailHtml;

export interface StandingsEntry {
  rank?: number;
  rankMin?: number;
  rankMax?: number;
  slug: string;
  name: string;
  version: string;
  role: 'champion' | 'challenger' | 'retired';
  isAnchor: boolean;
  provisional: boolean;
  elo: number;
  se: number;
  ci95: number;
  gxe: number;
  wins: number;
  losses: number;
  ties: number;
  matches: number;
  streak: string;
  losNext?: number;
}

export interface StandingsLadder {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  team: db.TeamMode;
  status: db.LadderStatus;
  archivedAt?: number;
  archiveHref?: string;
  teamsHref?: string;
  standings: StandingsEntry[];
}

export interface PairingAgentSummary {
  slug?: string;
  name?: string;
  version?: string;
}

export interface LadderPairingSummary {
  low: PairingAgentSummary;
  high: PairingAgentSummary;
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
  matches: number;
  lowLos?: number;
}

export interface LadderSnapshotPoint {
  bucketAt: number;
  slug: string;
  name: string;
  version: string;
  elo: number;
  se: number;
  matches: number;
}

export interface ExpectedOpenAfterSummary {
  ladderId: string;
  name: string;
  href: string;
  settled: boolean;
  settlingEta?: ratings.LadderSettlingEta;
}

export interface LadderDocument extends StandingsLadder {
  pairings: LadderPairingSummary[];
  snapshots: LadderSnapshotPoint[];
  stats?: stats.LadderData;
  settled?: boolean;
  settlingEta?: ratings.LadderSettlingEta;
  expectedOpenAfter?: ExpectedOpenAfterSummary;
}

export interface ArchivedLadderSummary {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  team: db.TeamMode;
  status: 'settling' | 'archived';
  settled?: boolean;
  archivedAt?: number;
  settlingEta?: ratings.LadderSettlingEta;
  href: string;
  archiveHref?: string;
  teamsHref?: string;
  winner?: {
    slug: string;
    name: string;
    version: string;
    elo: number;
    ci95: number;
    gxe: number;
    wins: number;
    losses: number;
    ties: number;
  };
}

export interface ArenaTournamentSummary {
  id: string;
  name: string;
  format: string;
  status: db.TournamentStatus;
  startsAt: number;
  closesAt: number;
  completedAt?: number;
  href: string;
  archiveHref?: string;
  winner?: {
    slug: string;
    name: string;
    version: string;
    elo: number;
    ci95: number;
    points: number;
    wins: number;
    losses: number;
    ties: number;
  };
}

export interface StandingsDocument {
  updatedAt: number;
  ladders: Record<string, StandingsLadder>;
  archivedLadders: ArchivedLadderSummary[];
  tournaments: ArenaTournamentSummary[];
}

export interface LadderTeamsDocument {
  ladderId: string;
  name: string;
  format: string;
  archivedAt?: number;
  entrants: Array<{
    slug: string;
    name: string;
    submittedAt: number;
    teams: Array<{
      index: number;
      hash: string;
      packed: string;
      paste: string;
    }>;
  }>;
}

export interface Options {
  db: db.Database;
  arena: arena.Handle;
  wiki?: wiki.Wiki;
  publicDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  now?: () => number;
}

export interface ProjectMeta {
  id: string;
  site?: string;
  company?: projects.Project['company'];
  active?: number | [number, number];
  license?: string;
  source?: string;
  engine?: projects.Project['engine'];
  language?: string | string[];
}

function buildLadderTeamsDocument(
  db: db.Database,
  ladder: db.LadderRow
): LadderTeamsDocument {
  const dex = getDex(ladder.format);
  const roster = db.getActiveRosterForLadder(ladder.id);
  return {
    ladderId: ladder.id,
    name: ladder.name,
    format: ladder.format,
    archivedAt: ladder.archivedAt,
    entrants: roster.map(r => ({
      slug: r.agentSlug,
      name: r.agentName,
      submittedAt: r.submittedAt,
      teams: r.teams.map(t => ({
        index: t.index,
        hash: hashTeam(t.packed),
        packed: t.packed,
        paste: Team.unpack(t.packed, dex)?.export() ?? '',
      })),
    })),
  };
}

export interface LogoSize {
  width: number;
  height: number;
}

const projectMetaCache = new Map<
  string,
  {mtimeMs: number; meta: Map<string, ProjectMeta>; logoSizes: Map<string, LogoSize>}
>();

function loadProjectCatalog(
  staticDir: string
): {meta: Map<string, ProjectMeta>; logoSizes: Map<string, LogoSize>} {
  const file = path.join(staticDir, 'projects.yml');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return {meta: new Map(), logoSizes: new Map()};
  }
  const hit = projectMetaCache.get(file);
  if (hit?.mtimeMs === mtimeMs) return {meta: hit.meta, logoSizes: hit.logoSizes};

  const meta = new Map<string, ProjectMeta>();
  const logoSizes = new Map<string, LogoSize>();
  const parsed = yaml.parse(fs.readFileSync(file, 'utf8')) as projects.Project[] | undefined;
  if (Array.isArray(parsed)) {
    for (const p of parsed) {
      if (!p.name) continue;
      const id = p.name.replaceAll(' ', '');
      meta.set(p.name, {
        id,
        site: p.site,
        company: p.company,
        active: p.active,
        license: p.license,
        source: p.source,
        engine: p.engine,
        language: p.language,
      });
      const logo = p.arena?.logo;
      if (
        logo &&
        typeof logo === 'object' &&
        Number.isInteger(logo.width) &&
        logo.width > 0 &&
        Number.isInteger(logo.height) &&
        logo.height > 0
      ) {
        logoSizes.set(p.name, {width: logo.width, height: logo.height});
      }
    }
  }
  projectMetaCache.set(file, {mtimeMs, meta, logoSizes});
  return {meta, logoSizes};
}

const arenaBlurbCache = new Map<string, {mtimeMs: number; html: string}>();

function loadArenaBlurbHtml(staticDir: string): string {
  const file = path.join(staticDir, 'arena.dj');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return '';
  }
  const hit = arenaBlurbCache.get(file);
  if (hit?.mtimeMs === mtimeMs) return hit.html;
  const html = site.html.render(fs.readFileSync(file, 'utf8'));
  arenaBlurbCache.set(file, {mtimeMs, html});
  return html;
}

export interface AgentLinkContext {
  publicDir: string;
  projectMeta: ReadonlyMap<string, ProjectMeta>;
  logoSizes?: ReadonlyMap<string, LogoSize>;
  profileSlugs?: ReadonlySet<string>;
  ladderHash?: string;
}

export function resolveAgentHref(
  links: AgentLinkContext,
  slug: string,
  name: string,
  ladderHash?: string
): string | undefined {
  const {projectMeta, profileSlugs} = links;
  if (profileSlugs?.has(slug)) {
    const hash = ladderHash ?? links.ladderHash;
    const suffix = hash ? `#${encodeURIComponent(hash.toLowerCase())}` : '';
    return `/projects/${encodeURIComponent(slug)}/${suffix}`;
  }
  const meta = projectMeta.get(name);
  if (meta) {
    return `/projects/#${meta.id}`;
  }
  return undefined;
}

const renderAgentLink = fmt.renderAgentLink;

export const formatRelativeTime = fmt.formatRelativeTime;

export function formatShortDay(dayUtc: string): string {
  const parts = dayUtc.split('-');
  if (parts.length !== 3) return dayUtc;
  const monthIdx = Number(parts[1]) - 1;
  const dayNum = Number(parts[2]);
  const m = MONTHS[monthIdx];
  if (!m || !Number.isFinite(dayNum)) return dayUtc;
  return `${m} ${dayNum}`;
}

export interface StreakDisplayInput {
  matches: number;
  currentWinStreak: number;
  currentLossStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  currentUnbeatenStreak: number;
  currentWinlessStreak: number;
  maxUnbeatenStreak: number;
  maxWinlessStreak: number;
}

export function formatStreakTooltip(s: StreakDisplayInput): string | undefined {
  if (s.matches <= 0) return undefined;
  let cur: string;
  if (s.currentWinStreak > 0) {
    cur = `${s.currentWinStreak} consecutive ${s.currentWinStreak === 1 ? 'win' : 'wins'}`;
  } else if (s.currentLossStreak > 0) {
    cur = `${s.currentLossStreak} consecutive ${s.currentLossStreak === 1 ? 'loss' : 'losses'}`;
  } else {
    const ties = Math.max(1, Math.min(s.currentUnbeatenStreak, s.currentWinlessStreak));
    cur = `${ties} consecutive ${ties === 1 ? 'tie' : 'ties'}`;
  }
  let run = '';
  if (
    s.currentUnbeatenStreak > s.currentWinlessStreak &&
    s.currentUnbeatenStreak > s.currentWinStreak &&
    s.currentUnbeatenStreak > 1
  ) {
    run = ` (${s.currentUnbeatenStreak} unbeaten)`;
  } else if (
    s.currentWinlessStreak > s.currentUnbeatenStreak &&
    s.currentWinlessStreak > s.currentLossStreak &&
    s.currentWinlessStreak > 1
  ) {
    run = ` (${s.currentWinlessStreak} winless)`;
  }
  return (
    `Current: ${cur}${run}\n` +
    `Longest: ${s.maxUnbeatenStreak} unbeaten / ${s.maxWinlessStreak} winless · ` +
    `${s.maxWinStreak}W / ${s.maxLossStreak}L`
  );
}

export function computeStreakDisplay(s: StreakDisplayInput): {
  text: string;
  node: util.Child;
  title?: string;
  sortVal: number;
} {
  const title = formatStreakTooltip(s);
  if (s.currentWinStreak >= 3) {
    const t = `W${s.currentWinStreak}`;
    return {
      text: t,
      node: <span className='yes'>{t}</span>,
      title,
      sortVal: 10000 + s.currentWinStreak,
    };
  }
  if (s.currentWinStreak >= 1) {
    const t = `W${s.currentWinStreak}`;
    return {text: t, node: t, title, sortVal: 10000 + s.currentWinStreak};
  }
  if (s.currentLossStreak >= 3) {
    const t = `L${s.currentLossStreak}`;
    return {
      text: t,
      node: <span className='no'>{t}</span>,
      title,
      sortVal: -10000 - s.currentLossStreak,
    };
  }
  if (s.currentLossStreak >= 1) {
    const t = `L${s.currentLossStreak}`;
    return {text: t, node: t, title, sortVal: -10000 - s.currentLossStreak};
  }
  if (s.currentUnbeatenStreak > s.currentWinlessStreak) {
    const t = `U${s.currentUnbeatenStreak}`;
    return {
      text: t,
      node: s.currentUnbeatenStreak >= 3 ? <span className='yes'>{t}</span> : t,
      title,
      sortVal: s.currentUnbeatenStreak,
    };
  }
  if (s.currentWinlessStreak > s.currentUnbeatenStreak) {
    const t = `S${s.currentWinlessStreak}`;
    return {
      text: t,
      node: s.currentWinlessStreak >= 3 ? <span className='no'>{t}</span> : t,
      title,
      sortVal: -s.currentWinlessStreak,
    };
  }
  if (s.currentUnbeatenStreak > 0) {
    const t = `T${s.currentUnbeatenStreak}`;
    return {text: t, node: t, title, sortVal: 0};
  }
  if (s.matches > 0) {
    return {text: 'T1', node: 'T1', title, sortVal: 0};
  }
  return {text: '—', node: <span className='muted'>—</span>, sortVal: 0};
}

export const STREAK_HEADER_TITLE =
  'Current match streak: W = wins, L = losses, U = unbeaten (W/T), S = slump (winless, L/T), ' +
  'T = pure ties';

export interface AdjacentLosOptions {
  targetVersionIds?: ReadonlySet<number>;
  loadAllPairs?: () => db.PairAggregateRow[];
}

// Computes pairwise Likelihood of Superiority (LOS) for each ranked entrant against the entrant
// ranked immediately below them (`#r` vs `#(r+1)`). Uses precomputed `pair_aggregates.low_los`
// when the two versions have already faced each other, falling back to a single warm-started
// Full-ladder covariance solve when an adjacent pair has 0 direct games.
export function computeAdjacentLosMap(
  entries: db.LeaderboardEntryView[],
  pairs: db.PairAggregateRow[],
  ladderStatus?: db.LadderStatus,
  opts?: AdjacentLosOptions
): Map<number, number> {
  const ranked = entries
    .filter(e => (
      ladderStatus === 'archived'
        ? e.rankCurrent !== undefined
        : (e.role === 'champion' || e.role === 'challenger') && e.rankCurrent !== undefined
    ))
    .sort((a, b) => a.rankCurrent! - b.rankCurrent!);

  const result = new Map<number, number>();
  if (ranked.length < 2) return result;

  const pairMap = new Map<string, db.PairAggregateRow>();
  for (const p of pairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }

  let fallbackSolve: ReturnType<typeof ratings.solveIndexedRatings> | undefined;

  for (let r = 0; r < ranked.length - 1; r++) {
    const cur = ranked[r];
    if (opts?.targetVersionIds && !opts.targetVersionIds.has(cur.versionId)) continue;
    const next = ranked[r + 1];
    const lowId = Math.min(cur.versionId, next.versionId);
    const highId = Math.max(cur.versionId, next.versionId);
    const pair = pairMap.get(`${lowId}:${highId}`);
    if (pair?.lowLos !== undefined) {
      const los = cur.versionId === lowId ? pair.lowLos : 1 - pair.lowLos;
      result.set(cur.versionId, los);
    } else {
      fallbackSolve ??= ratings.solveIndexedRatings(
        entries,
        opts?.loadAllPairs ? opts.loadAllPairs() : pairs
      );
      const idxCur = fallbackSolve.indexByVer.get(cur.versionId);
      const idxNext = fallbackSolve.indexByVer.get(next.versionId);
      if (idxCur !== undefined && idxNext !== undefined) {
        const los = ratings.computeLOS(
          fallbackSolve.theta,
          fallbackSolve.covariance,
          fallbackSolve.indexByVer.size,
          idxCur,
          idxNext
        );
        result.set(cur.versionId, los);
      }
    }
  }

  return result;
}

export interface MatchRecordCounts {
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
}

export const WTL_HEADER_TITLE =
  '2-game blind-pair Match Wins (WW, WT/TW) – Ties (WL/LW/TT) – Losses (LL, TL/LT)';

export function perspectiveMatchCounts(
  pair: MatchRecordCounts,
  isLow: boolean
): MatchRecordCounts {
  return isLow
    ? {ww: pair.ww, wt: pair.wt, split: pair.split, tl: pair.tl, ll: pair.ll}
    : {ww: pair.ll, wt: pair.tl, split: pair.split, tl: pair.wt, ll: pair.ww};
}

export function formatMatchRecordTooltip(counts: MatchRecordCounts): string {
  return (
    `W: ${counts.ww} WW, ${counts.wt} WT/TW · ` +
    `T: ${counts.split} WL/LW/TT · ` +
    `L: ${counts.ll} LL, ${counts.tl} TL/LT`
  );
}

function selectLadderEntriesForMode(
  classified: readonly arena.ClassifiedLadderEntry[],
  mode: LadderVersionMode,
  limit = LADDER_VISUAL_LIMIT
): arena.ClassifiedLadderEntry[] {
  const out: arena.ClassifiedLadderEntry[] = [];
  for (const item of classified) {
    if (item.entry.matches <= 0) continue;
    if (mode === 'active' && !item.isEffectiveActive) continue;
    if (mode === 'best' && !item.isBestOverall) continue;
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function truncateHistoryLabel(name: string, maxChars: number): string {
  return name.length > maxChars ? `${name.slice(0, maxChars - 1)}…` : name;
}

const HISTORY_NARROW_CHARS = 'ilIjtfr.,:;!\'| ()[]/-';
const HISTORY_WIDE_CHARS = 'MW@%…';

export function estimateHistoryLabelWidth(text: string, bold: boolean): number {
  // Approximate rendered SVG width (viewBox units at font-size 10.5) for proportional sans-serif
  // fonts (Roboto / Helvetica Neue / Arial), with small headroom for cross-OS metric variance.
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (HISTORY_NARROW_CHARS.includes(ch)) {
      width += 3.5;
    } else if (HISTORY_WIDE_CHARS.includes(ch) || code >= 0x2e80) {
      width += 10.2;
    } else if ((code >= 65 && code <= 90) || ch === 'm' || ch === 'w') {
      width += 7.6;
    } else {
      width += 5.9;
    }
  }
  return Math.ceil(width * (bold ? 1.07 : 1));
}

const DAY_SECONDS = 86_400;
const MAX_CHART_POINTS = 96;
// Hide early low-match, high-uncertainty snapshots (~1–15 matches) from rating history charts so
// noisy initial spikes do not distort the Y-axis or curves before ratings stabilize (SE <= 60).
export const HISTORY_PLOT_MAX_SE = 60;

export function isPlottableHistorySe(se: number, rankCurrent?: number): boolean {
  return rankCurrent !== undefined || se <= HISTORY_PLOT_MAX_SE;
}

export interface EloAxis {
  min: number;
  max: number;
  step: number;
}

export function computeEloAxis(elos: Iterable<number>): EloAxis {
  let minPt = Infinity;
  let maxPt = -Infinity;
  for (const elo of elos) {
    if (elo < minPt) minPt = elo;
    if (elo > maxPt) maxPt = elo;
  }
  if (!Number.isFinite(minPt) || !Number.isFinite(maxPt)) {
    return {min: 1400, max: 1600, step: 100};
  }
  // Pad by 15 Elo so curves near a gridline keep breathing room without tripping an extra band.
  const pad = 15;
  let min = Math.min(1500, Math.floor((minPt - pad) / 100) * 100);
  let max = Math.max(1500, Math.ceil((maxPt + pad) / 100) * 100);
  if (max - min < 200) {
    min = Math.min(min, 1400);
    max = Math.max(max, 1600);
  }
  if (max - min <= 600) {
    return {min, max, step: 100};
  }
  // Above a 600-Elo spread, switch to 200-Elo ticks anchored on 1500 (..., 1300, 1500, 1700, ...)
  // so the 1500 anchor gridline always renders and tick labels never crowd the plot height.
  const step = 200;
  min = 1500 - Math.ceil(Math.max(0, 1500 - (minPt - pad)) / step) * step;
  max = 1500 + Math.ceil(Math.max(0, (maxPt + pad) - 1500) / step) * step;
  return {min, max, step};
}

export function downsampleHistorySeries<
  T extends {bucketAt: number; versionId?: number; provisional?: boolean}
>(
  pts: readonly T[],
  spanSeconds: number
): T[] {
  if (pts.length <= 2) return [...pts];
  // Preserve full 4-hourly resolution up to 14 days (~84 points); above that, step cleanly to
  // daily or multi-day display buckets while keeping endpoints, version-change markers, and
  // provisional-to-ranked transitions intact.
  let stride = SNAPSHOT_BUCKET_SECONDS;
  if (spanSeconds > 14 * DAY_SECONDS) {
    const days = Math.max(1, Math.ceil(spanSeconds / (MAX_CHART_POINTS * DAY_SECONDS)));
    stride = days * DAY_SECONDS;
  }
  if (stride <= SNAPSHOT_BUCKET_SECONDS) return [...pts];

  const out: T[] = [];
  let currentBucket = -1;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    const isEdge = i === 0 || i === pts.length - 1;
    const isTransition =
      i > 0 && (
        (pt.versionId !== undefined && pt.versionId !== pts[i - 1].versionId) ||
        (pt.provisional !== undefined && pt.provisional !== pts[i - 1].provisional)
      );
    const bucket = Math.floor(pt.bucketAt / stride);
    if (isEdge || isTransition || out.length === 0) {
      out.push(pt);
      currentBucket = bucket;
    } else if (bucket === currentBucket) {
      const prev = out[out.length - 1];
      const prevIsStart = out.length === 1;
      const prevIsTransition =
        out.length >= 2 && (
          (prev.versionId !== undefined && prev.versionId !== out[out.length - 2].versionId) ||
          (prev.provisional !== undefined && prev.provisional !== out[out.length - 2].provisional)
        );
      if (prevIsStart || prevIsTransition) {
        out.push(pt);
      } else {
        out[out.length - 1] = pt;
      }
    } else {
      out.push(pt);
      currentBucket = bucket;
    }
  }
  return out;
}

export interface ConfidenceBandPoint {
  x: number;
  elo: number;
  se: number;
  provisional: boolean;
}

export function renderConfidenceBand(opts: {
  id: string;
  points: readonly ConfidenceBandPoint[];
  mapY: (elo: number) => number;
  color: string;
  opacity: number;
}): {def?: util.Html; polygon: util.Html} {
  const {id, points, mapY, color, opacity} = opts;
  const upper = points.map(p => `${p.x},${mapY(p.elo + 1.96 * p.se)}`);
  const lower = [...points].reverse().map(p => `${p.x},${mapY(p.elo - 1.96 * p.se)}`);
  const polyPts = [...upper, ...lower].join(' ');

  const isProvisional = (p: ConfidenceBandPoint): boolean => p.provisional && p.se > RANKED_MAX_SE;
  const precisionOpacity = (se: number): number => {
    const ratio = RANKED_MAX_SE / se;
    return opacity * ratio * ratio;
  };
  const roundOpacity = (op: number): string => String(Math.round(op * 10000) / 10000);

  const x0 = points[0].x;
  const x1 = points[points.length - 1].x;
  const firstRankedIdx = points.findIndex(p => !isProvisional(p));
  const uniformProvisional =
    firstRankedIdx < 0 && points.every(p => Math.abs(p.se - points[0].se) < 1e-4);
  const allProvisionalEndOpacity =
    firstRankedIdx < 0 ? precisionOpacity(points[points.length - 1].se) : opacity;

  // Fade provisional bands linearly from `0` at the left edge of the plotted series so bands never
  // start with a hard vertical cliff even when an agent crosses `HISTORY_PLOT_MAX_SE` mid-bucket.
  // Graduated series ramp linearly to full `opacity` at the first ranked point; still-provisional
  // series ramp to their endpoint's `(RANKED_MAX_SE / se)^2` precision opacity (keeping uniform-SE
  // stubs as a faint flat fill so single-bucket curves remain visible).
  const opacities = points.map((p, idx) => {
    if (!isProvisional(p)) return opacity;
    if (firstRankedIdx > 0 && idx < firstRankedIdx) {
      const fadeSpan = points[firstRankedIdx].x - x0;
      return fadeSpan > 0 ? opacity * ((p.x - x0) / fadeSpan) : opacity;
    }
    if (firstRankedIdx < 0) {
      if (uniformProvisional || x1 <= x0) return precisionOpacity(p.se);
      return allProvisionalEndOpacity * ((p.x - x0) / (x1 - x0));
    }
    return precisionOpacity(p.se);
  });

  const allEqual = opacities.every(op => Math.abs(op - opacities[0]) < 1e-4);
  if (allEqual || x1 <= x0) {
    return {
      polygon: (
        <polygon points={polyPts} fill={color} fill-opacity={roundOpacity(opacities[0])} />
      ),
    };
  }

  const keyStops: Array<{x: number; op: number}> = [{x: points[0].x, op: opacities[0]}];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = keyStops[keyStops.length - 1];
    const next = {x: points[i + 1].x, op: opacities[i + 1]};
    const dx = next.x - prev.x;
    const expected = dx > 0
      ? prev.op + ((points[i].x - prev.x) / dx) * (next.op - prev.op)
      : prev.op;
    if (Math.abs(opacities[i] - expected) > 1e-4) {
      keyStops.push({x: points[i].x, op: opacities[i]});
    }
  }
  keyStops.push({x: points[points.length - 1].x, op: opacities[points.length - 1]});

  const span = x1 - x0;
  const stops = keyStops.map(s => {
    const offset = `${Math.round(((s.x - x0) / span) * 10000) / 100}%`;
    return <stop offset={offset} stop-color={color} stop-opacity={roundOpacity(s.op)} />;
  });

  return {
    def: (
      <linearGradient id={id} x1='0%' y1='0%' x2='100%' y2='0%'>
        {stops}
      </linearGradient>
    ),
    polygon: <polygon points={polyPts} fill={`url(#${id})`} />,
  };
}

function formatHistoryTick(epochSeconds: number, showTime: boolean): string {
  const day = formatShortDay(util.formatUtcDate(epochSeconds));
  if (!showTime) return day;
  const hh = String(new Date(epochSeconds * 1000).getUTCHours()).padStart(2, '0');
  return `${day} ${hh}:00`;
}

export function renderSeasonDividers(opts: {
  earliestBucketByLadder: ReadonlyMap<string, number>;
  latestBucketByLadder?: ReadonlyMap<string, number>;
  seasonStartFor?: (ladderId: string) => number | undefined;
  labelFor: (ladderId: string) => string | undefined;
  minBucket: number;
  maxBucket: number;
  xLeft: number;
  xRight: number;
  lineY1: number;
  lineY2: number;
  labelY: number;
  mapX: (bucketAt: number) => number;
}): {lines: util.Child[]; labels: util.Child[]} {
  const {
    earliestBucketByLadder, latestBucketByLadder, seasonStartFor, labelFor, minBucket, maxBucket,
    xLeft, xRight, lineY1, lineY2, labelY, mapX,
  } = opts;
  const lines: util.Child[] = [];
  const labels: util.Child[] = [];
  if (earliestBucketByLadder.size <= 1) return {lines, labels};
  const orderedSeasons = [...earliestBucketByLadder.entries()].sort((a, b) => a[1] - b[1]);
  const dividers = orderedSeasons.map(([lid, bAt], idx) => {
    if (idx === 0) return {lid, bAt, x: xLeft};
    // Place the changeover divider at the new ruleset's actual start boundary (when it lies cleanly
    // between the previous ruleset's end and the new ruleset's first plottable snapshot) so the
    // initial provisional ramp sits inside the new ruleset's span rather than the old one's.
    const prevLast = latestBucketByLadder?.get(orderedSeasons[idx - 1][0]);
    const rawStart = seasonStartFor?.(lid);
    const dividerBucket = rawStart !== undefined &&
      rawStart <= bAt &&
      (prevLast === undefined || rawStart >= prevLast)
      ? rawStart
      : bAt;
    return {lid, bAt: dividerBucket, x: mapX(dividerBucket)};
  });
  for (let sIdx = 0; sIdx < dividers.length; sIdx++) {
    const {lid, bAt, x} = dividers[sIdx];
    if (sIdx > 0 && bAt > minBucket && bAt < maxBucket) {
      lines.push(<line x1={x} y1={lineY1} x2={x} y2={lineY2} />);
    }
    const label = labelFor(lid);
    if (!label) continue;
    const spanStart = sIdx === 0 ? xLeft : x;
    const spanEnd = sIdx + 1 < dividers.length ? dividers[sIdx + 1].x : xRight;
    const spanWidth = spanEnd - spanStart;
    const estWidth = estimateHistoryLabelWidth(label, false);
    if (spanWidth >= estWidth + 8) {
      const half = estWidth / 2;
      const labelXPos = Math.max(
        spanStart + half + 4,
        Math.min(spanEnd - half - 4, (spanStart + spanEnd) / 2)
      );
      labels.push(<text x={Math.round(labelXPos * 10) / 10} y={labelY}>{label}</text>);
    }
  }
  return {lines, labels};
}

function isLadderSettledWithEta(
  db: db.Database,
  ladder: db.LadderRow,
  eta: ratings.LadderSettlingEta | undefined
): boolean {
  if (ladder.status !== 'settling') return false;
  return eta ? eta.provisionalCount === 0 : db.isLadderSettled(ladder);
}

function renderHistorySection(
  ladder: db.LadderRow,
  selected: readonly arena.ClassifiedLadderEntry[],
  snapshots: readonly db.LadderSnapshotHistoryRow[],
  nowSec: number,
  mode: LadderVersionMode,
  slotSeasons?: readonly db.LadderRow[]
): {node: util.Child; isEmpty: boolean} {
  const isArchived = ladder.status === 'archived';
  const isSlotHistory = Boolean(slotSeasons && slotSeasons.length > 1);
  if (selected.length === 0) {
    return {
      node: <p className='empty-state muted'>No rating history yet.</p>,
      isEmpty: true,
    };
  }

  const stitchByAgent = mode === 'best' || (isSlotHistory && mode === 'active');
  const endRefSeconds = isArchived ? (ladder.archivedAt ?? nowSec) : nowSec;
  const nowBucket = snapshotBucketAt(endRefSeconds);
  const seasonById = new Map<string, db.LadderRow>(
    (slotSeasons ?? [ladder]).map(s => [s.id, s])
  );
  const seasonOrder = new Map<string, number>();
  [...(slotSeasons ?? [ladder])]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .forEach((s, idx) => seasonOrder.set(s.id, idx));
  const compareSeasonPoints = (a: PlottedPoint, b: PlottedPoint) =>
    a.bucketAt - b.bucketAt ||
    (seasonOrder.get(a.ladderId) ?? 0) - (seasonOrder.get(b.ladderId) ?? 0) ||
    a.ladderId.localeCompare(b.ladderId);
  const snapsByKey = new Map<number, db.LadderSnapshotHistoryRow[]>();
  for (const s of snapshots) {
    if (s.matches <= 0) continue;
    const key = stitchByAgent ? s.agentId : s.versionId;
    const list = snapsByKey.get(key) ?? [];
    list.push(s);
    snapsByKey.set(key, list);
  }

  interface PlottedPoint {
    ladderId: string;
    bucketAt: number;
    versionId: number;
    version: string;
    elo: number;
    se: number;
    provisional: boolean;
  }

  const isProvisionalPoint = (se: number, rankCurrent?: number): boolean =>
    rankCurrent === undefined && se > RANKED_MAX_SE;

  const rawSeriesByKey = new Map<number, PlottedPoint[]>();
  const allBucketsSet = new Set<number>();
  const earliestBucketByLadder = new Map<string, number>();
  const latestBucketByLadder = new Map<string, number>();

  for (const item of selected) {
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const raw = snapsByKey.get(key) ?? [];

    const bySeasonBucket = new Map<string, PlottedPoint>();
    for (const r of raw) {
      if (!isPlottableHistorySe(r.se, r.rankCurrent)) continue;
      const provisional = isProvisionalPoint(r.se, r.rankCurrent);
      const bk = isSlotHistory ? `${r.ladderId}:${r.bucketAt}` : String(r.bucketAt);
      const prev = bySeasonBucket.get(bk);
      // In stitched `best` mode, prefer ranked snapshots over a newly submitted provisional
      // version in the same bucket so early low-match spikes don't override a ranked curve.
      const beatsPrev =
        !prev ||
        (prev.provisional !== provisional ? !provisional : r.elo > prev.elo);
      if (beatsPrev) {
        bySeasonBucket.set(bk, {
          ladderId: r.ladderId,
          bucketAt: r.bucketAt,
          versionId: r.versionId,
          version: r.version,
          elo: r.elo,
          se: r.se,
          provisional,
        });
      }
    }

    // Keep live/stitched curves reaching `nowBucket` at current Elo once the entry clears the
    // history SE gate, while letting retired versions end at their last recorded snapshot.
    const entryPlottable = isEntryRanked(e) || e.se <= HISTORY_PLOT_MAX_SE;
    const entryLadder = seasonById.get(e.ladderId) ?? ladder;
    const entrySeasonArchived = entryLadder.status === 'archived';
    const shouldExtendToNow =
      entryPlottable &&
      !entrySeasonArchived &&
      (stitchByAgent || !item.isRetired || bySeasonBucket.size === 0);
    if (shouldExtendToNow) {
      const targetBucket = !entrySeasonArchived && item.isRetired && e.retiredAt !== undefined
        ? snapshotBucketAt(e.retiredAt)
        : nowBucket;
      const bk = isSlotHistory ? `${e.ladderId}:${targetBucket}` : String(targetBucket);
      bySeasonBucket.set(bk, {
        ladderId: e.ladderId,
        bucketAt: targetBucket,
        versionId: e.versionId,
        version: e.version,
        elo: e.elo,
        se: e.se,
        provisional: !isEntryRanked(e),
      });
    } else if (entryPlottable && entrySeasonArchived && bySeasonBucket.size === 0) {
      const targetBucket = snapshotBucketAt(entryLadder.archivedAt ?? endRefSeconds);
      const bk = isSlotHistory ? `${e.ladderId}:${targetBucket}` : String(targetBucket);
      bySeasonBucket.set(bk, {
        ladderId: e.ladderId,
        bucketAt: targetBucket,
        versionId: e.versionId,
        version: e.version,
        elo: e.elo,
        se: e.se,
        provisional: !isEntryRanked(e),
      });
    }

    const pts = [...bySeasonBucket.values()].sort(compareSeasonPoints);
    for (const pt of pts) {
      allBucketsSet.add(pt.bucketAt);
      const prevMin = earliestBucketByLadder.get(pt.ladderId);
      if (prevMin === undefined || pt.bucketAt < prevMin) {
        earliestBucketByLadder.set(pt.ladderId, pt.bucketAt);
      }
      const prevMax = latestBucketByLadder.get(pt.ladderId);
      if (prevMax === undefined || pt.bucketAt > prevMax) {
        latestBucketByLadder.set(pt.ladderId, pt.bucketAt);
      }
    }
    rawSeriesByKey.set(key, pts);
  }

  const allBuckets = [...allBucketsSet].sort((a, b) => a - b);
  if (allBuckets.length === 0) {
    return {
      node: <p className='empty-state muted'>No rating history yet.</p>,
      isEmpty: true,
    };
  }
  const minBucket = allBuckets[0];
  const maxBucket = allBuckets[allBuckets.length - 1];
  const spanSeconds = Math.max(0, maxBucket - minBucket);
  const showTime = spanSeconds > 0 && spanSeconds < 48 * 3600;

  const seriesByKey = new Map<number, PlottedPoint[]>();
  for (const [key, pts] of rawSeriesByKey) {
    if (!isSlotHistory) {
      seriesByKey.set(key, downsampleHistorySeries(pts, spanSeconds));
    } else {
      const bySeason = new Map<string, PlottedPoint[]>();
      for (const pt of pts) {
        const list = bySeason.get(pt.ladderId) ?? [];
        list.push(pt);
        bySeason.set(pt.ladderId, list);
      }
      const combined: PlottedPoint[] = [];
      for (const sPts of bySeason.values()) {
        combined.push(...downsampleHistorySeries(sPts, spanSeconds));
      }
      combined.sort(compareSeasonPoints);
      seriesByKey.set(key, combined);
    }
  }

  const plottedElos: number[] = [];
  for (const pts of seriesByKey.values()) {
    for (const pt of pts) plottedElos.push(pt.elo);
  }
  const {min: axisMin, max: axisMax, step: axisStep} = computeEloAxis(plottedElos);

  const agentCounts = new Map<number, number>();
  for (const item of selected) {
    agentCounts.set(item.entry.agentId, (agentCounts.get(item.entry.agentId) ?? 0) + 1);
  }

  const labelTextByIndex = new Map<number, string>();
  let maxLabelWidth = 0;
  for (let aIdx = 0; aIdx < selected.length; aIdx++) {
    const e = selected[aIdx].entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const pts = seriesByKey.get(key);
    if (!pts || pts.length === 0) continue;
    const hasDupAgent = !stitchByAgent && (agentCounts.get(e.agentId) ?? 0) > 1;
    const displayName = truncateHistoryLabel(e.agentName, hasDupAgent ? 10 : 14);
    const verSuffix = hasDupAgent ? ` ${truncateHistoryLabel(e.version, 6)}` : '';
    const text = `${displayName}${verSuffix} (${Math.round(pts[pts.length - 1].elo)})`;
    labelTextByIndex.set(aIdx, text);
    const width = estimateHistoryLabelWidth(text, aIdx <= 1);
    if (width > maxLabelWidth) maxLabelWidth = width;
  }

  const chartWidth = 760;
  const labelGap = 7;
  const rightPad = 4;
  const yTop = 25;
  const yBottom = 205;
  const xLeft = 45;
  // Reserve only the right-hand gutter needed by this chart's actual series labels (capped so
  // wide names still leave room for the plot and short names keep the rightmost X tick in-bounds).
  const xRight = Math.max(560, Math.min(715, chartWidth - labelGap - maxLabelWidth - rightPad));
  const labelX = xRight + labelGap;

  // Map bucket timestamps proportionally by UTC seconds so irregular snapshot gaps reflect true
  // elapsed time rather than stretching sparse early intervals to equal pixel widths.
  const mapX = (bucketAt: number): number => {
    if (maxBucket <= minBucket) return xRight;
    const frac = (bucketAt - minBucket) / (maxBucket - minBucket);
    return Math.round((xLeft + frac * (xRight - xLeft)) * 10) / 10;
  };
  const mapY = (elo: number): number => {
    const clamped = Math.max(axisMin, Math.min(axisMax, elo));
    const frac = (axisMax - clamped) / Math.max(1, axisMax - axisMin);
    return Math.round((yTop + frac * (yBottom - yTop)) * 10) / 10;
  };

  const gridLines: util.Child[] = [];
  const yLabels: util.Child[] = [];
  for (let tick = axisMax; tick >= axisMin; tick -= axisStep) {
    const y = mapY(tick);
    gridLines.push(
      tick === 1500 ? (
        <line
          x1={xLeft}
          y1={y}
          x2={xRight}
          y2={y}
          stroke-opacity='0.28'
          stroke-dasharray='3,3'
        />
      ) : (
        <line x1={xLeft} y1={y} x2={xRight} y2={y} />
      )
    );
    yLabels.push(<text x='38' y={y + 4}>{tick}</text>);
  }
  gridLines.push(<line x1={xLeft} y1='215' x2={xRight} y2='215' />);

  const xLabels: util.Child[] = [];
  if (maxBucket <= minBucket) {
    xLabels.push(<text x={xLeft} y='234'>{formatHistoryTick(minBucket, false)}</text>);
    const endLabel = isArchived ? formatHistoryTick(nowBucket, false) : 'Today';
    xLabels.push(<text x={xRight} y='234'>{endLabel}</text>);
  } else {
    const seenTickX = new Set<number>();
    const minTickGap = showTime ? 95 : 55;
    const tickCount = Math.min(5, allBuckets.length);
    for (let k = 0; k < tickCount; k++) {
      const targetSec = minBucket + (k / (tickCount - 1)) * (maxBucket - minBucket);
      let bestBucket = allBuckets[0];
      let bestDist = Infinity;
      for (const b of allBuckets) {
        const dist = Math.abs(b - targetSec);
        if (dist < bestDist) {
          bestDist = dist;
          bestBucket = b;
        }
      }
      const x = mapX(bestBucket);
      if ([...seenTickX].some(prevX => Math.abs(prevX - x) < minTickGap)) continue;
      seenTickX.add(x);
      const isEndNow =
        !isArchived && bestBucket === nowBucket && bestBucket === allBuckets[allBuckets.length - 1];
      const label = isEndNow
        ? (showTime ? 'Now' : 'Today')
        : formatHistoryTick(bestBucket, showTime);
      xLabels.push(<text x={x} y='234'>{label}</text>);
    }
  }

  interface LabelSpec {
    y: number;
    text: string;
    color: string;
    bold: boolean;
    retired: boolean;
  }

  const labelSpecs: LabelSpec[] = [];
  const svgDefs: util.Child[] = [];
  const svgElements: util.Child[] = [];
  const ciLeaderIdx = selected.findIndex(item => {
    const k = stitchByAgent ? item.entry.agentId : item.entry.versionId;
    return (seriesByKey.get(k)?.length ?? 0) >= 2;
  });

  for (let aIdx = selected.length - 1; aIdx >= 0; aIdx--) {
    const item = selected[aIdx];
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const color = SERIES_COLORS[aIdx % SERIES_COLORS.length];
    const pts = seriesByKey.get(key) ?? [];
    if (pts.length === 0) continue;

    const coords = pts.length === 1 && maxBucket <= minBucket
      ? [
        {x: xLeft, y: mapY(pts[0].elo), pt: pts[0]},
        {x: xRight, y: mapY(pts[0].elo), pt: pts[0]},
      ]
      : pts.map(pt => ({x: mapX(pt.bucketAt), y: mapY(pt.elo), pt}));

    if (aIdx === ciLeaderIdx && coords.length >= 2) {
      const seasonSegments: Array<typeof coords> = [];
      for (const c of coords) {
        const lastSeg = seasonSegments[seasonSegments.length - 1];
        if (lastSeg?.[0].pt.ladderId === c.pt.ladderId) {
          lastSeg.push(c);
        } else {
          seasonSegments.push([c]);
        }
      }
      seasonSegments.forEach((seg, segIdx) => {
        if (seg.length < 2) return;
        const band = renderConfidenceBand({
          id: seasonSegments.length > 1
            ? `history-ci-${ladder.id}-${mode}-${segIdx}`
            : `history-ci-${ladder.id}-${mode}`,
          points: seg.map(c => ({
            x: c.x,
            elo: c.pt.elo,
            se: c.pt.se,
            provisional: c.pt.provisional,
          })),
          mapY,
          color,
          opacity: 0.1,
        });
        if (band.def) svgDefs.push(band.def);
        svgElements.push(band.polygon);
      });
    }

    const strokeW = aIdx === 0 ? '2.25' : aIdx === 1 ? '1.85' : '1.65';
    const isRetiredLine = !isArchived && item.isRetired;
    if (coords.length >= 2) {
      const runs: Array<{provisional: boolean; coords: typeof coords}> = [];
      for (let k = 1; k < coords.length; k++) {
        if (coords[k].pt.ladderId !== coords[k - 1].pt.ladderId) continue;
        const segProvisional = coords[k - 1].pt.provisional || coords[k].pt.provisional;
        const lastRun = runs[runs.length - 1];
        if (
          lastRun?.provisional === segProvisional &&
          lastRun.coords[lastRun.coords.length - 1] === coords[k - 1]
        ) {
          lastRun.coords.push(coords[k]);
        } else {
          runs.push({provisional: segProvisional, coords: [coords[k - 1], coords[k]]});
        }
      }
      for (const run of runs) {
        const polyPts = run.coords.map(c => `${c.x},${c.y}`).join(' ');
        // Dotted (`0.1,4.5` with round caps) marks provisional segments; dashed (`5,3`) marks
        // retired versions so the two states remain visually distinct when both appear.
        const dashArray = run.provisional
          ? '0.1,4.5'
          : isRetiredLine
            ? '5,3'
            : undefined;
        const strokeOpacity = isRetiredLine
          ? '0.65'
          : run.provisional
            ? '0.8'
            : undefined;
        svgElements.push(
          <polyline
            fill='none'
            stroke={color}
            stroke-width={strokeW}
            stroke-dasharray={dashArray}
            stroke-linecap={run.provisional ? 'round' : undefined}
            stroke-opacity={strokeOpacity}
            points={polyPts}
          />
        );
      }
      // Plot isolated single-bucket season points when multi-season series don't form a 2+ segment.
      const singleSeasonBuckets = new Set(runs.flatMap(r => r.coords));
      for (const c of coords) {
        if (singleSeasonBuckets.has(c)) continue;
        svgElements.push(
          <circle
            cx={c.x}
            cy={c.y}
            r='3'
            fill={color}
            fill-opacity={isRetiredLine ? '0.65' : c.pt.provisional ? '0.8' : undefined}
          />
        );
      }
    } else {
      svgElements.push(
        <circle
          cx={coords[0].x}
          cy={coords[0].y}
          r='3'
          fill={color}
          fill-opacity={isRetiredLine ? '0.65' : coords[0].pt.provisional ? '0.8' : undefined}
        />
      );
    }

    if (stitchByAgent) {
      for (let k = 1; k < pts.length; k++) {
        if (pts[k].ladderId === pts[k - 1].ladderId && pts[k].versionId !== pts[k - 1].versionId) {
          const cx = mapX(pts[k].bucketAt);
          const cy = mapY(pts[k].elo);
          svgElements.push(
            <circle cx={cx} cy={cy} r='2.5' fill={color}>
              <title>{pts[k].version}</title>
            </circle>
          );
        }
      }
    }

    const lastCoord = coords[coords.length - 1];
    if (aIdx === 0 && coords.length >= 2) {
      svgElements.push(
        <circle
          cx={lastCoord.x}
          cy={lastCoord.y}
          r='3'
          fill={color}
          fill-opacity={isRetiredLine ? '0.65' : lastCoord.pt.provisional ? '0.8' : undefined}
        />
      );
    }

    labelSpecs.push({
      y: lastCoord.y + 3,
      text: labelTextByIndex.get(aIdx)!,
      color,
      bold: aIdx <= 1,
      retired: isRetiredLine,
    });
  }

  labelSpecs.sort((a, b) => a.y - b.y);
  const minGap = 12.5;
  for (let i = 1; i < labelSpecs.length; i++) {
    if (labelSpecs[i].y - labelSpecs[i - 1].y < minGap) {
      labelSpecs[i].y = labelSpecs[i - 1].y + minGap;
    }
  }
  if (labelSpecs.length > 0 && labelSpecs[labelSpecs.length - 1].y > 214) {
    labelSpecs[labelSpecs.length - 1].y = 214;
    for (let i = labelSpecs.length - 2; i >= 0; i--) {
      if (labelSpecs[i + 1].y - labelSpecs[i].y < minGap) {
        labelSpecs[i].y = Math.max(18, labelSpecs[i + 1].y - minGap);
      }
    }
  }

  const labelEls = labelSpecs.map(l => (
    <text
      x={labelX}
      y={Math.round(l.y * 10) / 10}
      fill={l.color}
      fill-opacity={l.retired ? '0.75' : undefined}
      font-size='10.5'
      font-weight={l.bold ? 'bold' : undefined}
    >
      {l.text}
    </text>
  ));

  const {lines: seasonDividerLines, labels: seasonDividerLabels} = isSlotHistory
    ? renderSeasonDividers({
      earliestBucketByLadder,
      latestBucketByLadder,
      seasonStartFor: lid => {
        const s = seasonById.get(lid);
        return s ? snapshotBucketAt(s.createdAt) : undefined;
      },
      labelFor: lid => seasonById.get(lid)?.name,
      minBucket,
      maxBucket,
      xLeft,
      xRight,
      lineY1: yTop - 6,
      lineY2: yBottom + 10,
      labelY: yTop - 10,
      mapX,
    })
    : {lines: [], labels: []};

  const ariaLabel = `${ladder.name} Top Agent Rating History`;
  return {
    node: (
      <figure className='chart'>
        <svg viewBox={`0 0 ${chartWidth} 245`} role='img' aria-label={ariaLabel}>
          {svgDefs.length > 0 && <defs>{svgDefs}</defs>}
          <g stroke='currentColor' stroke-opacity='0.12' stroke-width='1'>
            {gridLines}
          </g>
          {seasonDividerLines.length > 0 && (
            <g stroke='currentColor' stroke-opacity='0.24' stroke-width='1' stroke-dasharray='3,3'>
              {seasonDividerLines}
            </g>
          )}
          {seasonDividerLabels.length > 0 && (
            <g fill='currentColor' fill-opacity='0.5' font-size='10' text-anchor='middle'>
              {seasonDividerLabels}
            </g>
          )}
          <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='end'>
            {yLabels}
          </g>
          <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='middle'>
            {xLabels}
          </g>
          {svgElements}
          {labelEls}
        </svg>
      </figure>
    ),
    isEmpty: false,
  };
}

function renderMatchupsSection(
  selected: readonly arena.ClassifiedLadderEntry[],
  pairMap: ReadonlyMap<string, db.PairAggregateRow>,
  links: AgentLinkContext
): {node: util.Child; isEmpty: boolean} {
  if (selected.length < 2) {
    return {
      node: <p className='empty-state muted'>Not enough entrants for matchups yet.</p>,
      isEmpty: true,
    };
  }

  const isCompact = selected.length >= 9;

  // Note: `&nbsp;` prevents `site`'s `html-minifier` (`removeEmptyElements: true`)
  // from stripping the top-left corner `<th>` cell.
  const colHeaders = selected.map(item => {
    const p = item.entry;
    const canWrap = p.agentName.includes(' ');
    const tip = `${p.agentName} ${p.version}${item.isRetired ? ' (retired)' : ''}`;
    return (
      <th title={tip}>
        <span className={canWrap ? 'th-name can-wrap' : 'th-name'}>{p.agentName}</span>
        <span className='th-ver'>{p.version}</span>
      </th>
    );
  });

  const bodyRows = selected.map(rowItem => {
    const rowEntry = rowItem.entry;
    const rowHref = resolveAgentHref(links, rowEntry.agentSlug, rowEntry.agentName);
    const rowClasses: string[] = [];
    if (rowItem.isRetired || rowItem.isSecondaryActive) rowClasses.push('secondary');
    if (rowItem.isProvisional) rowClasses.push('provisional');
    const rowTip =
      `${rowEntry.agentName} ${rowEntry.version}${rowItem.isRetired ? ' (retired)' : ''}`;

    const cells = selected.map(colItem => {
      const colEntry = colItem.entry;
      if (rowEntry.versionId === colEntry.versionId) {
        return <td className='diag'>—</td>;
      }
      const lowId = Math.min(rowEntry.versionId, colEntry.versionId);
      const highId = Math.max(rowEntry.versionId, colEntry.versionId);
      const pair = pairMap.get(`${lowId}:${highId}`);
      if (!pair) {
        return <td className='muted'>—</td>;
      }
      const isLow = rowEntry.versionId === lowId;
      const counts = perspectiveMatchCounts(pair, isLow);
      const wins = counts.ww + counts.wt;
      const losses = counts.ll + counts.tl;
      const ties = counts.split;
      const total = wins + losses + ties;
      if (total === 0) {
        return <td className='muted'>—</td>;
      }
      const scorePct = ((wins + 0.5 * ties) / total) * 100;
      const scoreStr = `${scorePct.toFixed(1)}%`;
      const cls = fmt.heatmapClass(scorePct);
      const losPart = pair.lowLos !== undefined
        ? ` · LOS ${((isLow ? pair.lowLos : 1 - pair.lowLos) * 100).toFixed(1)}%`
        : '';
      const tip = `${total} matches · ${formatMatchRecordTooltip(counts)}${losPart}`;
      return (
        <td className={cls || undefined} title={tip}>
          {scorePct > 50 ? <strong>{scoreStr}</strong> : scoreStr}
          <span className='sub'>{wins}–{ties}–{losses}</span>
        </td>
      );
    });

    return (
      <tr className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}>
        <td title={rowTip}>
          {renderAgentLink(rowEntry.agentName, rowHref, rowItem.isRankedPrimary)}{' '}
          <code className='muted'>{rowEntry.version}</code>
        </td>
        {cells}
      </tr>
    );
  });

  return {
    node: (
      <div className='table-wrap'>
        <table className={isCompact ? 'matrix compact' : 'matrix'}>
          <thead>
            <tr>
              <th>{util.raw('&nbsp;')}</th>
              {colHeaders}
            </tr>
          </thead>
          <tbody>
            {bodyRows}
          </tbody>
        </table>
      </div>
    ),
    isEmpty: false,
  };
}

function buildStandingsLadder(
  l: db.LadderRow,
  entries: db.LeaderboardEntryView[],
  pairs: db.PairAggregateRow[],
  urlKey: string,
  publicDir: string
): StandingsLadder {
  const adjacentLos = computeAdjacentLosMap(entries, pairs, l.status);
  const jsonRows: StandingsEntry[] = [];

  if (l.status === 'upcoming') {
    const activeEntrants = entries
      .filter(e => e.role === 'champion' || e.role === 'challenger')
      .sort((a, b) => a.submittedAt - b.submittedAt || a.versionId - b.versionId);
    for (const e of activeEntrants) {
      jsonRows.push({
        slug: e.agentSlug,
        name: e.agentName,
        version: e.version,
        role: e.role,
        isAnchor: e.isAnchor,
        provisional: true,
        elo: Math.round(e.elo),
        se: Math.round(e.se * 10) / 10,
        ci95: Math.round(1.96 * e.se),
        gxe: Math.round(e.gxe * 10) / 10,
        wins: e.ww + e.wt,
        losses: e.ll + e.tl,
        ties: e.split,
        matches: e.matches,
        streak: '—',
      });
    }
  } else {
    for (const {entry: e, isProvisional, isRankedPrimary} of arena.classifyLadderEntries(
      entries,
      l.status
    )) {
      const streak = computeStreakDisplay(e);
      const adjLos = isRankedPrimary ? adjacentLos.get(e.versionId) : undefined;
      jsonRows.push({
        rank: isRankedPrimary ? e.rankCurrent : undefined,
        rankMin: isRankedPrimary ? e.rankMin : undefined,
        rankMax: isRankedPrimary ? e.rankMax : undefined,
        slug: e.agentSlug,
        name: e.agentName,
        version: e.version,
        role: e.role,
        isAnchor: e.isAnchor,
        provisional: isProvisional,
        elo: Math.round(e.elo),
        se: Math.round(e.se * 10) / 10,
        ci95: Math.round(1.96 * e.se),
        gxe: Math.round(e.gxe * 10) / 10,
        wins: e.ww + e.wt,
        losses: e.ll + e.tl,
        ties: e.split,
        matches: e.matches,
        streak: streak.text,
        losNext: adjLos !== undefined ? Math.round(adjLos * 1000) / 10 : undefined,
      });
    }
  }

  const archive = arena.resolveLadderArchive(publicDir, l);
  const urlEnc = encodeURIComponent(urlKey);
  const teamsHref = arena.isPoolsLadderPublic(l)
    ? `/arena/ladders/${urlEnc}/teams.json`
    : undefined;

  return {
    id: l.id,
    slot: l.slot,
    name: l.name,
    format: l.format,
    team: l.team,
    status: l.status,
    archivedAt: l.archivedAt,
    archiveHref: archive?.href,
    teamsHref,
    standings: jsonRows,
  };
}

function buildLadderDocument(opts: {
  ladder: db.LadderRow;
  urlKey: string;
  db: db.Database;
  publicDir: string;
  links?: AgentLinkContext;
  nowSec?: number;
}): LadderDocument {
  const {ladder: l, urlKey, db, publicDir, links, nowSec = Math.floor(Date.now() / 1000)} = opts;
  const entries = db.getLeaderboardEntries(l.id);
  const pairs = db.getPairAggregatesForLadder(l.id);
  const snapshots = db.getRatingSnapshotsForLadder(l.id).sort((a, b) => (
    a.bucketAt - b.bucketAt || a.versionId - b.versionId
  ));
  const standingsLadder = buildStandingsLadder(l, entries, pairs, urlKey, publicDir);
  const entryByVer = new Map(entries.map(e => [e.versionId, e]));
  const allSlotSeasons = urlKey === l.slot && l.status !== 'upcoming'
    ? db.getLadders().filter(s => s.slot === l.slot)
    : [];
  const ladderStats = l.status !== 'upcoming'
    ? stats.computeLadder({
      db,
      ladder: l,
      entries,
      pairs,
      slotLadders: allSlotSeasons.length > 1 ? allSlotSeasons : undefined,
      resolveHref: links
        ? (slug, name) => resolveAgentHref(links, slug, name, arena.ladderKey(l))
        : undefined,
      nowSeconds: nowSec,
    })
    : undefined;

  let settlingEta: ratings.LadderSettlingEta | undefined;
  let expectedOpenAfter: ExpectedOpenAfterSummary | undefined;
  if (l.status === 'settling') {
    settlingEta = arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set([l.id]),
      nowSeconds: nowSec,
      preloaded: new Map([[l.id, {entries, pairs}]]),
    }).get(l.id);
  } else if (l.status === 'upcoming') {
    const settlingSibling = db.getLadders().find(
      s => s.slot === l.slot && s.status === 'settling'
    );
    if (settlingSibling) {
      const siblingEta = arena.projectArenaSettlingEtas(db, {
        targetLadderIds: new Set([settlingSibling.id]),
        nowSeconds: nowSec,
      }).get(settlingSibling.id);
      const siblingSettled = isLadderSettledWithEta(db, settlingSibling, siblingEta);
      expectedOpenAfter = {
        ladderId: settlingSibling.id,
        name: settlingSibling.name,
        href: arena.ladderHref(settlingSibling),
        settled: siblingSettled,
        ...(siblingEta ? {settlingEta: siblingEta} : {}),
      };
    }
  }

  const settled = isLadderSettledWithEta(db, l, settlingEta);

  return {
    ...standingsLadder,
    ...(settled ? {settled: true} : {}),
    ...(settlingEta ? {settlingEta} : {}),
    ...(expectedOpenAfter ? {expectedOpenAfter} : {}),
    pairings: pairs.map(p => {
      const low = entryByVer.get(p.lowVersionId);
      const high = entryByVer.get(p.highVersionId);
      return {
        low: {
          slug: low?.agentSlug,
          name: low?.agentName,
          version: low?.version,
        },
        high: {
          slug: high?.agentSlug,
          name: high?.agentName,
          version: high?.version,
        },
        ww: p.ww,
        wt: p.wt,
        split: p.split,
        tl: p.tl,
        ll: p.ll,
        matches: p.ww + p.wt + p.split + p.tl + p.ll,
        lowLos: p.lowLos !== undefined ? Math.round(p.lowLos * 1000) / 10 : undefined,
      };
    }),
    snapshots: snapshots.map(s => ({
      bucketAt: s.bucketAt,
      slug: s.agentSlug,
      name: s.agentName,
      version: s.version,
      elo: Math.round(s.elo),
      se: Math.round(s.se * 10) / 10,
      matches: s.matches,
    })),
    ...(ladderStats && ladderStats.summary.matches > 0 ? {stats: ladderStats} : {}),
  };
}

function renderLadderHtml(opts: {
  ladder: db.LadderRow;
  currentLadders: db.LadderRow[];
  allLadders: db.LadderRow[];
  urlKey: string;
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  liveMatch?: arena.LiveMatch;
  scheduler?: arena.SchedulerSnapshot;
  restarting?: boolean;
  nowSec: number;
}): string {
  const {
    ladder: l,
    currentLadders,
    allLadders,
    urlKey,
    db,
    renderer,
    links: baseLinks,
    liveMatch,
    scheduler,
    restarting,
    nowSec,
  } = opts;
  const links: AgentLinkContext = {...baseLinks, ladderHash: arena.ladderKey(l)};
  const {publicDir, projectMeta} = links;
  const entries = db.getLeaderboardEntries(l.id);
  const pairs = db.getPairAggregatesForLadder(l.id);
  const classified = arena.classifyLadderEntries(entries, l.status);
  const seasonRank: Record<db.LadderStatus, number> = {
    active: 0,
    upcoming: 0,
    settling: 1,
    archived: 2,
  };
  const slotSeasons = allLadders
    .filter(s => s.slot === l.slot)
    .sort(
      (a, b) =>
        seasonRank[a.status] - seasonRank[b.status] ||
        b.createdAt - a.createdAt ||
        b.id.localeCompare(a.id)
    );
  const multiSeason = slotSeasons.length > 1;
  const isSlotPage = urlKey === l.slot && multiSeason && l.status !== 'upcoming';

  const selectedByMode: Record<LadderVersionMode, arena.ClassifiedLadderEntry[]> = {
    active: selectLadderEntriesForMode(classified, 'active'),
    best: selectLadderEntriesForMode(classified, 'best'),
    all: selectLadderEntriesForMode(classified, 'all'),
  };
  const historySelectedByMode: Record<LadderVersionMode, arena.ClassifiedLadderEntry[]> =
    isSlotPage
      ? (() => {
        const allSeasonClassified = slotSeasons.map(s => ({
          season: s,
          classified: s.id === l.id
            ? classified
            : arena.classifyLadderEntries(db.getLeaderboardEntries(s.id), s.status),
        }));
        const mergeForMode = (mode: LadderVersionMode): arena.ClassifiedLadderEntry[] => {
          const out: arena.ClassifiedLadderEntry[] = [];
          const seen = new Set<number>();
          for (const {classified: clsList} of allSeasonClassified) {
            for (const item of clsList) {
              if (item.entry.matches <= 0) continue;
              if (mode === 'active' && !item.isEffectiveActive) continue;
              if (mode === 'best' && !item.isBestOverall) continue;
              const dedupeKey = mode === 'all' ? item.entry.versionId : item.entry.agentId;
              if (seen.has(dedupeKey)) continue;
              seen.add(dedupeKey);
              out.push(item);
              if (out.length >= LADDER_VISUAL_LIMIT) return out;
            }
          }
          return out;
        };
        return {
          active: mergeForMode('active'),
          best: mergeForMode('best'),
          all: mergeForMode('all'),
        };
      })()
      : selectedByMode;
  const historyAgentIds = new Set<number>();
  for (const mode of LADDER_VERSION_MODES) {
    for (const item of historySelectedByMode[mode]) historyAgentIds.add(item.entry.agentId);
  }
  const snapshots = historyAgentIds.size > 0
    ? (isSlotPage
      ? db.getRatingSnapshotsForLadders(slotSeasons.map(s => s.id), [...historyAgentIds])
      : db.getRatingSnapshotsForLadder(l.id, [...historyAgentIds]))
    : [];
  const adjacentLos = computeAdjacentLosMap(entries, pairs, l.status);
  const isArchived = l.status === 'archived';

  const formatNavItems: util.Child[] = [];
  currentLadders.forEach((other, idx) => {
    if (idx > 0) formatNavItems.push(' — ');
    const href = `/arena/ladders/${encodeURIComponent(other.slot)}/`;
    const isCurrent = other.slot === l.slot;
    const slotLabel = other.slot.toUpperCase();
    formatNavItems.push(
      <li id={other.slot}>
        <a href={href} className='subtle' aria-current={isCurrent ? 'page' : undefined}>
          {isCurrent ? <strong>{slotLabel}</strong> : slotLabel}
        </a>
      </li>
    );
  });

  let standingsPane: util.Child;

  const settlingSibling = l.status === 'upcoming'
    ? slotSeasons.find(s => s.status === 'settling')
    : undefined;
  const upcomingEmptyMsg = settlingSibling
    ? 'No entries submitted yet.'
    : `The ${l.name} ladder is upcoming — accepting initial entries before matchmaking begins.`;
  if (entries.length === 0) {
    const msg = l.status === 'upcoming'
      ? upcomingEmptyMsg
      : isArchived
        ? `The ${l.name} ladder was archived with no completed entries.`
        : `No active entries on the ${l.name} ladder yet.`;
    standingsPane = <p className='empty-state muted'>{msg}</p>;
  } else if (l.status === 'upcoming') {
    const activeEntrants = entries
      .filter(e => e.role === 'champion' || e.role === 'challenger')
      .sort((a, b) => a.submittedAt - b.submittedAt || a.versionId - b.versionId);
    standingsPane = activeEntrants.length === 0 ? (
      <p className='empty-state muted'>{upcomingEmptyMsg}</p>
    ) : (
      <util.PaginatedTable
        className='standings-table'
        head={(
          <tr>
            <th>#</th>
            <th>Agent</th>
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          id: 'standings-pager',
          label: 'Entrants pagination',
          total: activeEntrants.length,
          singular: 'entrant',
          plural: 'entrants',
        }}
      >
        {activeEntrants.map((e, idx) => {
          const href = resolveAgentHref(links, e.agentSlug, e.agentName);
          return (
            <tr
              data-active='true'
              className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}
            >
              <td><strong>{idx + 1}</strong></td>
              <td>
                {renderAgentLink(e.agentName, href, true)}{' '}
                <code className='muted'>{e.version}</code>
              </td>
              <td className='num muted'>
                <util.Time
                  epoch={e.submittedAt}
                  format='date'
                  title={[{prefix: 'Submitted ', epoch: e.submittedAt}]}
                />
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    );
  } else {
    let activeCount = 0;
    const rows = classified.map(item => {
      const {
        entry: e,
        isRetired,
        isProvisional,
        isBestActive,
        isBestOverall,
        isSecondaryActive,
        isRankedPrimary,
      } = item;

      const classes: string[] = [];
      let rowTitle: string | undefined;

      if (isRetired) {
        classes.push('secondary', 'hide');
      } else {
        activeCount++;
        if (isProvisional) {
          classes.push('provisional');
          if (isSecondaryActive) classes.push('secondary');
          rowTitle = `Provisional (SE > ${RANKED_MAX_SE} Elo)`;
        } else if (isSecondaryActive) {
          classes.push('secondary');
        }
        if (activeCount > util.TABLE_PAGE_SIZE) {
          classes.push('hide');
        }
      }

      let rankCell: util.Child;
      if (isRankedPrimary) {
        const rankTitle = e.rankMin !== undefined && e.rankMax !== undefined
          ? (e.rankMin < e.rankMax
            ? `95% confidence rank range: #${e.rankMin}–#${e.rankMax}`
            : `Guaranteed #${e.rankMin} at 95% confidence`)
          : undefined;
        rankCell = <td title={rankTitle}><strong>{e.rankCurrent}</strong></td>;
      } else if (isSecondaryActive) {
        const anchorNote = e.isAnchor ? ' (1500 Elo anchor)' : '';
        rankCell = <td className='muted' title={`Secondary active version${anchorNote}`}>—</td>;
      } else {
        rankCell = <td className='muted'>—</td>;
      }

      const href = resolveAgentHref(links, e.agentSlug, e.agentName);
      const meta = projectMeta.get(e.agentName);
      const agentCell = (
        <td>
          {renderAgentLink(e.agentName, href, isRankedPrimary)}{' '}
          <code className='muted'>{e.version}</code>
          {isBestActive && meta?.source ? (
            <>
              {' '}
              <a href={meta.source} className='subtle ext' title='Source'>
                {util.raw(util.EXT_ICON)}
              </a>
            </>
          ) : undefined}
          {isRetired ? (
            <>
              {' '}
              <span className='muted'>(retired)</span>
            </>
          ) : undefined}
        </td>
      );

      const eloRounded = Math.round(e.elo);
      const ci95 = Math.round(1.96 * e.se);
      const eloCell = (
        <td className='num'>
          {isRankedPrimary ? <strong>{eloRounded}</strong> : eloRounded}{' '}
          <span className='muted'>±{ci95}</span>
        </td>
      );

      const gxeCell = <td className='num'>{e.gxe.toFixed(1)}%</td>;
      const wins = e.ww + e.wt;
      const losses = e.ll + e.tl;
      const ties = e.split;
      const wtlCell = (
        <td className='num' title={formatMatchRecordTooltip(e)}>
          {wins}–{ties}–{losses}
        </td>
      );

      const streak = computeStreakDisplay(e);
      const streakCell = <td className='center' title={streak.title}>{streak.node}</td>;

      const adjLos = isRankedPrimary ? adjacentLos.get(e.versionId) : undefined;
      const losCell = adjLos !== undefined
        ? <td className='num'>{(adjLos * 100).toFixed(1)}%</td>
        : <td className='num muted'>—</td>;

      return (
        <tr
          className={classes.length > 0 ? classes.join(' ') : undefined}
          data-retired={isRetired ? 'true' : undefined}
          data-active={!isRetired ? 'true' : undefined}
          data-best={isBestOverall ? 'true' : undefined}
          title={rowTitle}
        >
          {rankCell}
          {agentCell}
          {eloCell}
          {gxeCell}
          {wtlCell}
          {streakCell}
          {losCell}
        </tr>
      );
    });

    const thGxe = 'Expected win percentage against prior N(1500, 350^2)';
    const thWtl = WTL_HEADER_TITLE;
    const thStreak = STREAK_HEADER_TITLE;
    const thLos = 'Pairwise Likelihood of Superiority over the next-ranked agent';
    standingsPane = (
      <util.PaginatedTable
        className='standings-table'
        head={(
          <tr>
            <th
              title={
                `Official rank by MAP Elo (non-provisional, SE ≤ ${RANKED_MAX_SE})`
              }
            >
              #
            </th>
            <th>Agent</th>
            <th className='num' title='MAP Elo ± 95% Confidence Interval'>Elo</th>
            <th className='num' title={thGxe}>GXE</th>
            <th className='num' title={thWtl}>W–T–L</th>
            <th className='center' title={thStreak}>Streak</th>
            <th className='num' title={thLos}>LOS</th>
          </tr>
        )}
        pager={{
          id: 'standings-pager',
          label: 'Standings pagination',
          total: activeCount,
          singular: 'entry',
          plural: 'entries',
        }}
      >
        {rows}
      </util.PaginatedTable>
    );
  }

  const archive = arena.resolveLadderArchive(publicDir, l);
  const showArchive = Boolean(arena.isLadderPublic(l) && archive);
  const isUpcoming = l.status === 'upcoming';

  let ladderBottomNote: util.Child;
  if (showArchive && archive) {
    ladderBottomNote = (
      <p className='battle-note muted'>
        Data:{' '}
        <a href={archive.href}>
          <code>{archive.name}</code>
        </a>
      </p>
    );
  }

  const isLadderLive = l.status !== 'upcoming' && l.status !== 'archived' &&
    liveMatch !== undefined &&
    (liveMatch.ladderId ? liveMatch.ladderId === l.id : liveMatch.slot === l.slot);
  const ladderLiveNote: util.Child = isLadderLive && liveMatch ? (
    <p className='ladder-live'>
      <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>{' '}
      <a href='/arena/battles/' className='subtle'>
        {liveMatch.p1.name} vs. {liveMatch.p2.name}
      </a>
    </p>
  ) : undefined;

  let ladderStatusNote: util.Child;
  if (l.status === 'settling') {
    const settlingEta = arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set([l.id]),
      nowSeconds: nowSec,
      preloaded: new Map([[l.id, {entries, pairs}]]),
    }).get(l.id);
    const upcomingSibling = slotSeasons.find(s => s.status === 'upcoming');
    const provisionalCount = settlingEta?.provisionalCount ?? entries.filter(
      e => (e.role === 'champion' || e.role === 'challenger') && !isEntryRanked(e)
    ).length;
    const isSettled = provisionalCount === 0;
    const provisionalText =
      `${provisionalCount} provisional ${provisionalCount === 1 ? 'entry' : 'entries'} remaining`;
    const matchCount = settlingEta?.matchesRemaining ?? 0;
    const matchesText = `~${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`;
    ladderStatusNote = isSettled ? (
      <p className='ladder-status muted'>
        <strong>Settled</strong> — all entries ranked · awaiting archive
        {upcomingSibling && (
          <>
            {' · next: '}
            <a href={arena.ladderHref(upcomingSibling)}>{upcomingSibling.name}</a>
          </>
        )}
      </p>
    ) : (
      <p className='ladder-status muted'>
        <strong>Settling</strong> — {provisionalText}
        {settlingEta?.estimatedAt !== undefined ? (
          <>
            {' · est. settled '}
            <util.Time epoch={settlingEta.estimatedAt} format='date' />
            {matchCount > 0 && <> ({matchesText})</>}
          </>
        ) : matchCount > 0 ? (
          <> ({matchesText} remaining)</>
        ) : undefined}
        {upcomingSibling && (
          <>
            {' · next: '}
            <a href={arena.ladderHref(upcomingSibling)}>{upcomingSibling.name}</a>
          </>
        )}
      </p>
    );
  } else if (l.status === 'archived') {
    const bounds = db.getMatchBoundsForLadder(l.id);
    if (bounds) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong> —{' '}
          {bounds.firstAt === bounds.lastAt ? (
            <util.Time epoch={bounds.firstAt} format='date' />
          ) : (
            <>
              <util.Time epoch={bounds.firstAt} format='date' />
              {' \u2013 '}
              <util.Time epoch={bounds.lastAt} format='date' />
            </>
          )}
        </p>
      );
    } else if (l.archivedAt !== undefined) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong> — <util.Time epoch={l.archivedAt} format='date' />
        </p>
      );
    } else {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong>
        </p>
      );
    }
  } else if (l.status === 'upcoming') {
    const activeUpcoming = entries.filter(
      e => e.role === 'champion' || e.role === 'challenger'
    );
    const distinctUpcoming = new Set(activeUpcoming.map(e => e.agentId)).size;
    const readiness = distinctUpcoming >= l.min
      ? `${distinctUpcoming} entrants ready`
      : 'accepting entries';
    if (settlingSibling) {
      const siblingEta = arena.projectArenaSettlingEtas(db, {
        targetLadderIds: new Set([settlingSibling.id]),
        nowSeconds: nowSec,
      }).get(settlingSibling.id);
      const siblingSettled = isLadderSettledWithEta(db, settlingSibling, siblingEta);
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness}
          {siblingSettled ? (
            <>
              {' · awaiting archive of '}
              <a href={arena.ladderHref(settlingSibling)}>{settlingSibling.name}</a>
            </>
          ) : (
            <>
              {' · expected to open after '}
              <a href={arena.ladderHref(settlingSibling)}>{settlingSibling.name}</a>
              {' settles'}
              {siblingEta?.estimatedAt !== undefined && (
                <>
                  {' (est. '}
                  <util.Time epoch={siblingEta.estimatedAt} format='date' />
                  {')'}
                </>
              )}
            </>
          )}
        </p>
      );
    } else if (activeUpcoming.length > 0) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness}
        </p>
      );
    }
  }

  const historySeasons = isSlotPage ? slotSeasons : undefined;
  const historyByMode = {
    active: renderHistorySection(
      l, historySelectedByMode.active, snapshots, nowSec, 'active', historySeasons
    ),
    best: renderHistorySection(
      l, historySelectedByMode.best, snapshots, nowSec, 'best', historySeasons
    ),
    all: renderHistorySection(
      l, historySelectedByMode.all, snapshots, nowSec, 'all', historySeasons
    ),
  };
  const pairMap = new Map<string, db.PairAggregateRow>();
  for (const p of pairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }
  const matchupsByMode = {
    active: renderMatchupsSection(selectedByMode.active, pairMap, links),
    best: renderMatchupsSection(selectedByMode.best, pairMap, links),
    all: renderMatchupsSection(selectedByMode.all, pairMap, links),
  };

  const ladderContent = String(
    <>
      <nav aria-label='Format'>
        <ul>
          {formatNavItems}
        </ul>
      </nav>
      <div
        id='season-picker'
        className={multiSeason ? 'season-bar' : 'season-bar hide'}
      >
        <label htmlFor='season-select' className='muted'>Ruleset</label>
        <select id='season-select' className='min-select' aria-label='Ruleset'>
          {slotSeasons.map(s => (
            <option value={arena.ladderHref(s)} selected={s.id === l.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <nav className={`subnav${isUpcoming ? ' hide' : ''}`} aria-label='Version filter'>
        <ul>
          <li>
            <input type='radio' name='versions' id='ver-active' value='active' checked />
            <label htmlFor='ver-active'>Active</label>
          </li>
          {' — '}
          <li>
            <input type='radio' name='versions' id='ver-best' value='best' />
            <label htmlFor='ver-best'>Best</label>
          </li>
          {' — '}
          <li>
            <input type='radio' name='versions' id='ver-all' value='all' />
            <label htmlFor='ver-all'>All</label>
          </li>
        </ul>
      </nav>
      {ladderStatusNote}
      <section id='standings'>
        {(ladderLiveNote || !isUpcoming) && (
          <div className='ladder-bar'>
            {ladderLiveNote}
            {!isUpcoming && (
              <p className='ladder-battles'>
                <a
                  href={`/arena/battles/?ladder=${encodeURIComponent(l.id)}#history`}
                  className='subtle'
                >
                  Battles →
                </a>
              </p>
            )}
          </div>
        )}
        {standingsPane}
      </section>
      {l.status === 'active' || l.status === 'settling'
        ? matchmaking.renderLadderSection(
          arena.buildMatchmakingSnapshot(db, {
            scheduler,
            ladders: [l],
            includeAging: false,
            preloaded: new Map([[l.id, {entries, pairs}]]),
            resolveHref: (slug, name) => resolveAgentHref(links, slug, name),
          }),
          l.id
        )
        : undefined}
      {!isUpcoming
        ? stats.renderLadderSection(
          stats.computeLadder({
            db,
            ladder: l,
            entries,
            pairs,
            slotLadders: isSlotPage ? slotSeasons : undefined,
            resolveHref: (slug, name) => resolveAgentHref(links, slug, name),
            nowSeconds: nowSec,
          })
        )
        : undefined}
      <section
        id='history'
        className={historyByMode.active.isEmpty || isUpcoming ? 'hide' : undefined}
      >
        <h2><a href='#history' className='subtle'>History</a></h2>
        {LADDER_VERSION_MODES.map(m => (
          <div
            className={m === 'active' ? 'ver-pane' : 'ver-pane hide'}
            data-mode={m}
            data-empty={historyByMode[m].isEmpty ? 'true' : undefined}
          >
            {historyByMode[m].node}
          </div>
        ))}
      </section>
      <section
        id='matchups'
        className={matchupsByMode.active.isEmpty || isUpcoming ? 'hide' : undefined}
      >
        <h2><a href='#matchups' className='subtle'>Matchups</a></h2>
        {LADDER_VERSION_MODES.map(m => (
          <div
            className={m === 'active' ? 'ver-pane' : 'ver-pane hide'}
            data-mode={m}
            data-empty={matchupsByMode[m].isEmpty ? 'true' : undefined}
          >
            {matchupsByMode[m].node}
          </div>
        ))}
      </section>
      {ladderBottomNote}
      <script>{util.raw(bundleClient('client-ladder'))}</script>
    </>
  );

  const liveTournament = db.getRunningTournament();
  const ladderHeader = build.injectLiveBanner(
    build.header(<a href='/arena/' className='subtle'>Ladders</a>),
    liveTournament,
    restarting
  );
  const fullLadderName = arena.formatLadderFullName(l);
  return renderer.render({
    id: 'leaderboard',
    title: `Arena — ${fullLadderName} | pkmn.ai`,
    description:
      `Live ratings, standings, and match history for the ${fullLadderName} (${l.format}) ` +
      'competitive Pokémon AI ladder on pkmn.ai.',
    header: ladderHeader,
    path: `/arena/ladders/${urlKey}/`,
    style: ARENA_STYLE,
    content: ladderContent,
  });
}

function getSortedPastLadders(allLadders: db.LadderRow[]): db.LadderRow[] {
  return allLadders
    .filter(l => l.status === 'settling' || l.status === 'archived')
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'settling' ? -1 : 1;
      return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
    });
}

function buildStandingsDocument(opts: {
  db: db.Database;
  publicDir: string;
  nowSec: number;
}): StandingsDocument {
  const {db, publicDir, nowSec} = opts;
  const ladders = db.getCurrentLadders();
  const allLadders = db.getLadders();
  const pastLadders = getSortedPastLadders(allLadders);
  const hubSummaries = db.getLadderHubSummaries();
  const lastCompletedByLadder = db.getLastCompletedAtByLadder();

  let latestDataAt: number | undefined;
  const bumpLatest = (ts?: number) => {
    if (ts !== undefined && (latestDataAt === undefined || ts > latestDataAt)) latestDataAt = ts;
  };
  for (const ts of lastCompletedByLadder.values()) bumpLatest(ts);

  const jsonLadders: Record<string, StandingsLadder> = {};
  const preloaded = new Map<string, arena.PreloadedLadderData>();
  for (const l of ladders) {
    const entries = db.getLeaderboardEntries(l.id);
    const pairs = db.getPairAggregatesForLadder(l.id);
    preloaded.set(l.id, {entries, pairs});
    for (const e of entries) bumpLatest(e.submittedAt);
    jsonLadders[l.slot] = buildStandingsLadder(l, entries, pairs, l.slot, publicDir);
  }

  const settlingPastIds = pastLadders.filter(l => l.status === 'settling').map(l => l.id);
  const settlingEtas = settlingPastIds.length > 0
    ? arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set(settlingPastIds),
      nowSeconds: nowSec,
      preloaded,
    })
    : new Map<string, ratings.LadderSettlingEta>();

  const archivedLadderSummaries: ArchivedLadderSummary[] = pastLadders.map(l => {
    bumpLatest(l.archivedAt);
    const urlEnc = encodeURIComponent(l.id);
    const archive = arena.resolveLadderArchive(publicDir, l);
    const teamsHref = arena.isPoolsLadderPublic(l)
      ? `/arena/ladders/${urlEnc}/teams.json`
      : undefined;
    const settlingEta = l.status === 'settling' ? settlingEtas.get(l.id) : undefined;
    const settled = l.status === 'settling' &&
      (settlingEta ? settlingEta.provisionalCount === 0 : db.isLadderSettled(l));
    return {
      id: l.id,
      slot: l.slot,
      name: l.name,
      format: l.format,
      team: l.team,
      status: l.status as 'settling' | 'archived',
      ...(settled ? {settled: true} : {}),
      archivedAt: l.archivedAt,
      ...(settlingEta ? {settlingEta} : {}),
      href: `/arena/ladders/${urlEnc}/`,
      archiveHref: archive?.href,
      teamsHref,
      winner: hubSummaries.get(l.id)?.top1,
    };
  });

  const allTournaments = db.getTournaments();
  const tournamentSummaries: ArenaTournamentSummary[] = allTournaments.map(t => {
    bumpLatest(t.completedAt);
    const entrants = db.getTournamentEntrants(t.id);
    const top = entrants.find(e => e.finalRank === 1) ?? entrants[0];
    const archive = arena.resolveTournamentArchive(publicDir, t.id);
    return {
      id: t.id,
      name: t.name,
      format: t.format,
      status: t.status,
      startsAt: t.startsAt,
      closesAt: db.getTournamentClosesAt(t.startsAt),
      completedAt: t.completedAt,
      href: `/arena/tournaments/${encodeURIComponent(t.id)}/`,
      archiveHref: archive?.href,
      winner: top && t.status === 'completed'
        ? {
          slug: top.agentSlug,
          name: top.agentName,
          version: top.version,
          elo: Math.round(top.elo),
          ci95: Math.round(1.96 * top.se),
          points: top.points,
          wins: top.gameWins,
          losses: top.gameLosses,
          ties: top.gameTies,
        }
        : undefined,
    };
  });

  return {
    updatedAt: latestDataAt ?? nowSec,
    ladders: jsonLadders,
    archivedLadders: archivedLadderSummaries,
    tournaments: tournamentSummaries,
  };
}

function renderArenaHubHtml(opts: {
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  staticDir: string;
  liveMatch?: arena.LiveMatch;
  restarting?: boolean;
  nowSec: number;
}): string {
  const {db, renderer, links, staticDir, liveMatch, restarting, nowSec} = opts;
  const ladders = db.getCurrentLadders();
  const allLadders = db.getLadders();
  const pastLadders = getSortedPastLadders(allLadders);
  const hubSummaries = db.getLadderHubSummaries();
  const matchBoundsByLadder = db.getMatchBoundsByLadder();
  const arenaStats = stats.computeHubVitals(db, nowSec);

  const settlingPastIds = pastLadders.filter(l => l.status === 'settling').map(l => l.id);
  const settlingEtas = settlingPastIds.length > 0
    ? arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set(settlingPastIds),
      nowSeconds: nowSec,
    })
    : new Map<string, ratings.LadderSettlingEta>();

  const pastBySlot = new Map<string, db.LadderRow[]>();
  for (const l of pastLadders) {
    const list = pastBySlot.get(l.slot) ?? [];
    list.push(l);
    pastBySlot.set(l.slot, list);
  }

  const ladderSummaryRows: util.Child[] = [];
  for (const l of ladders) {
    const summary = hubSummaries.get(l.id);
    const slotPast = pastBySlot.get(l.slot) ?? [];
    const hasPast = slotPast.length > 0;
    const fmtTitle = FORMAT_TITLES[l.format] ?? l.format;
    const ladderHref = `/arena/ladders/${encodeURIComponent(l.slot)}/`;
    const ladderCell = (
      <td>
        <a href={ladderHref} className='subtle' title={fmtTitle}>
          <strong><tt>{l.slot.toUpperCase()}</tt></strong>
        </a>
      </td>
    );

    let leaderCell: util.Child;
    if (summary?.top1 !== undefined) {
      const w = summary.top1;
      const wHash = encodeURIComponent(arena.ladderKey(l).toLowerCase());
      const wHref = `/projects/${encodeURIComponent(w.slug)}/#${wHash}`;
      leaderCell = (
        <td>
          {renderAgentLink(w.name, wHref, true)}{' '}
          <code className='muted'>{w.version}</code>
        </td>
      );
    } else {
      const stateLabel = l.status === 'upcoming'
        ? 'Upcoming'
        : summary?.hasActiveEntries
          ? 'Provisional'
          : 'No entries yet';
      leaderCell = <td className='muted'>{stateLabel}</td>;
    }

    const isLive = l.status !== 'upcoming' && l.status !== 'archived' &&
      liveMatch !== undefined &&
      (liveMatch.ladderId ? liveMatch.ladderId === l.id : liveMatch.slot === l.slot);
    let lastCell: util.Child = <td className='num muted'>—</td>;
    if (isLive) {
      lastCell = (
        <td className='num'>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>
        </td>
      );
    } else if (l.status !== 'upcoming') {
      const lastTs = matchBoundsByLadder.get(l.id)?.lastAt;
      if (lastTs !== undefined) {
        lastCell = (
          <td
            className='num muted'
            data-ts={lastTs}
            {...util.localizedTitle([{epoch: lastTs}])}
          >
            {formatRelativeTime(nowSec, lastTs)}
          </td>
        );
      }
    }

    ladderSummaryRows.push(
      <tr
        className={hasPast ? 'battle-row' : undefined}
        data-slot={hasPast ? l.slot : undefined}
        tabIndex={hasPast ? 0 : undefined}
        aria-expanded={hasPast ? 'false' : undefined}
      >
        {ladderCell}
        {leaderCell}
        <td className='num'>{(summary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
        <td className='num'>{(summary?.matchCount ?? 0).toLocaleString('en-US')}</td>
        {lastCell}
      </tr>
    );

    for (const past of slotPast) {
      const pastSummary = hubSummaries.get(past.id);
      const pastHref = `/arena/ladders/${encodeURIComponent(past.id)}/`;
      const pastFmtTitle = FORMAT_TITLES[past.format] ?? past.format;
      const endTs = past.archivedAt ?? nowSec;
      const pastW = pastSummary?.top1;
      const pastWHash = encodeURIComponent(arena.ladderKey(past).toLowerCase());
      const pastLeaderCell = pastW ? (
        <td>
          {renderAgentLink(
            pastW.name,
            `/projects/${encodeURIComponent(pastW.slug)}/#${pastWHash}`,
            true
          )}{' '}
          <code className='muted'>{pastW.version}</code>
        </td>
      ) : (
        <td className='muted'>—</td>
      );
      const pastBounds = matchBoundsByLadder.get(past.id);
      const pastLastTs = pastBounds?.lastAt;
      const pastLastCell = pastLastTs !== undefined ? (
        <td
          className='num muted'
          data-ts={pastLastTs}
          {...util.localizedTitle([{epoch: pastLastTs}])}
        >
          {formatRelativeTime(nowSec, pastLastTs)}
        </td>
      ) : (
        <td className='num muted'>—</td>
      );

      const pastSettlingEta = past.status === 'settling' ? settlingEtas.get(past.id) : undefined;
      const pastSettled = past.status === 'settling' &&
        (pastSettlingEta ? pastSettlingEta.provisionalCount === 0 : db.isLadderSettled(past));
      ladderSummaryRows.push(
        <tr className='season-detail-row hide' data-season-for={l.slot}>
          <td className='season-name-cell'>
            <a href={pastHref} className='subtle' title={pastFmtTitle}>
              <strong><tt>{arena.formatLadderFullName(past)}</tt></strong>
            </a>
            <span className='season-meta muted'>
              {past.status === 'settling' ? (
                pastSettled ? (
                  'settled'
                ) : (
                  <>
                    settling
                    {pastSettlingEta?.estimatedAt !== undefined && (
                      <>
                        {' · est. '}
                        <util.Time epoch={pastSettlingEta.estimatedAt} format='date' />
                      </>
                    )}
                  </>
                )
              ) : pastBounds ? (
                pastBounds.firstAt === pastBounds.lastAt ? (
                  <util.Time epoch={pastBounds.firstAt} format='date' />
                ) : (
                  <>
                    <util.Time epoch={pastBounds.firstAt} format='date' />
                    {' \u2013 '}
                    <util.Time epoch={pastBounds.lastAt} format='date' />
                  </>
                )
              ) : (
                <>
                  <util.Time epoch={past.createdAt} format='date' />
                  {' \u2013 '}
                  <util.Time epoch={endTs} format='date' />
                </>
              )}
            </span>
          </td>
          {pastLeaderCell}
          <td className='num'>{(pastSummary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
          <td className='num'>{(pastSummary?.matchCount ?? 0).toLocaleString('en-US')}</td>
          {pastLastCell}
        </tr>
      );
    }
  }

  const allTournaments = db.getTournaments();
  const entrantsByTournament = new Map(
    allTournaments.map(t => [t.id, db.getTournamentEntrants(t.id)])
  );
  const blurbHtml = loadArenaBlurbHtml(staticDir);
  const tournamentsSummaryHtml = tournaments.renderArenaTournamentsSummaryHtml({
    db,
    links,
    tournaments: allTournaments,
    entrantsByTournament,
  });

  const arenaContent = String(
    <>
      <section id='overview' className='arena-blurb'>
        {util.raw(blurbHtml)}
      </section>
      <section id='ladders'>
        <h2><a href='#ladders' className='subtle'>Ladders</a></h2>
        <div className='table-wrap'>
          <table className='standings-table'>
            <thead>
              <tr>
                <th>Ladder</th>
                <th>Leader</th>
                <th className='num'>Entrants</th>
                <th className='num'>Matches</th>
                <th className='num'>Last</th>
              </tr>
            </thead>
            <tbody>{ladderSummaryRows}</tbody>
          </table>
        </div>
        {stats.renderHubVitals(arenaStats)}
      </section>
      <section id='tournaments'>
        <h2><a href='#tournaments' className='subtle'>Tournaments</a></h2>
        {util.raw(tournamentsSummaryHtml)}
      </section>
      <script>{util.raw(bundleClient('client-hub'))}</script>
    </>
  );

  return renderer.render({
    id: 'arena',
    title: 'Arena | pkmn.ai',
    description:
      'Live competitive Pokémon AI Arena leaderboards, blind-pair ladders, and tournaments ' +
      'across RBY, ADV, SV, Random Battles, and VGC.',
    header: build.injectLiveBanner(build.header('Arena'), db.getRunningTournament(), restarting),
    path: '/arena/',
    style: ARENA_STYLE,
    content: arenaContent,
  });
}

export function renderLivePanelInner(
  liveDoc: arena.LiveDocument | undefined,
  nowSec: number,
  links: AgentLinkContext,
  ladderMeta: Readonly<Record<string, {name: string; href: string; key?: string}>> = {},
  opts: {matchIdHref?: string; hidePickReason?: boolean; hidePickAging?: boolean} = {}
): util.Child {
  return battlesUi.renderLivePanelInnerNode({
    liveDoc,
    nowSeconds: nowSec,
    resolveHref: (slug, name, ladderHash) => resolveAgentHref(links, slug, name, ladderHash),
    ladderMeta,
    matchIdHref: opts.matchIdHref,
    hidePickReason: opts.hidePickReason,
    hidePickAging: opts.hidePickAging,
  });
}

function renderBattlesPage(opts: {
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  liveDoc?: arena.LiveDocument;
  scheduler?: arena.SchedulerSnapshot;
  recentMatchesLimit: number;
  nowSec: number;
  initialSlot?: string;
  initialLadderId?: string;
}): string {
  const {
    db,
    renderer,
    links,
    liveDoc,
    scheduler,
    recentMatchesLimit,
    nowSec,
    initialSlot,
    initialLadderId,
  } = opts;
  const {publicDir} = links;
  const countsBySlot = liveDoc?.countsBySlot ?? db.getMatchCountsBySlot();
  const allLadders = db.getLadders();
  const currentBySlot = new Map<db.LadderSlot, db.LadderRow>();
  for (const l of allLadders) {
    if (l.status === 'upcoming' || l.status === 'active') currentBySlot.set(l.slot, l);
  }
  const ladderMeta: Record<string, {name: string; href: string; key: string}> = {};
  for (const l of allLadders) {
    const entry = {
      name: arena.formatLadderFullName(l),
      href: arena.ladderHref(l),
      key: arena.ladderKey(l),
    };
    ladderMeta[l.id] = entry;
    if (currentBySlot.get(l.slot)?.id === l.id) ladderMeta[l.slot] = entry;
  }
  const filterSlots: Array<{slot: db.LadderSlot; name: string}> = [];
  const seenSlots = new Set<db.LadderSlot>();
  for (const l of allLadders) {
    if (seenSlots.has(l.slot)) continue;
    const current = currentBySlot.get(l.slot);
    if (!current && !(countsBySlot[l.slot] > 0)) continue;
    seenSlots.add(l.slot);
    filterSlots.push({
      slot: l.slot,
      name: l.slot.toUpperCase(),
    });
  }
  const activeLadder = initialLadderId
    ? allLadders.find(l => l.id === initialLadderId)
    : undefined;
  const activeSlot: 'all' | db.LadderSlot =
    activeLadder && seenSlots.has(activeLadder.slot)
      ? activeLadder.slot
      : initialSlot && seenSlots.has(initialSlot as db.LadderSlot)
        ? initialSlot as db.LadderSlot
        : 'all';
  const recentMatches = liveDoc && (liveDoc.pageSize ?? recentMatchesLimit) === recentMatchesLimit
    ? liveDoc.recentMatches
    : arena.enrichMatchViews(publicDir, db, db.getRecentMatches(recentMatchesLimit));
  const totalMatches = countsBySlot.all ?? recentMatches.length;
  let historyMatches: arena.BattleHistoryEntry[];
  let historyTotal: number;
  if (activeLadder) {
    const ladderPage = db.getMatchesPage({
      ladderId: activeLadder.id,
      limit: recentMatchesLimit,
      offset: 0,
    });
    historyMatches = arena.enrichMatchViews(publicDir, db, ladderPage.matches);
    historyTotal = ladderPage.total;
  } else if (activeSlot === 'all') {
    historyMatches = recentMatches;
    historyTotal = totalMatches;
  } else {
    historyMatches = arena.enrichMatchViews(publicDir, db, db.getMatchesPage({
      slot: activeSlot,
      limit: recentMatchesLimit,
      offset: 0,
      knownTotal: countsBySlot[activeSlot] ?? 0,
    }).matches);
    historyTotal = countsBySlot[activeSlot] ?? historyMatches.length;
  }

  const formatFilterItems = filterSlots.map(s => (
    <>
      {' — '}
      <li>
        <input
          type='radio'
          name='bformat'
          id={`bf-${s.slot}`}
          value={s.slot}
          checked={activeSlot === s.slot}
        />
        <label htmlFor={`bf-${s.slot}`}>{s.slot.toUpperCase()}</label>
      </li>
    </>
  ));

  const agentLinks: Record<string, string> = {};
  if (links.profileSlugs) {
    for (const slug of links.profileSlugs) {
      agentLinks[slug] = `/projects/${encodeURIComponent(slug)}/`;
    }
  }
  const linkMatches = activeSlot === 'all'
    ? recentMatches
    : [...recentMatches, ...historyMatches];
  for (const m of linkMatches) {
    for (const side of [m.p1, m.p2]) {
      if (!agentLinks[side.slug]) {
        const href = resolveAgentHref(links, side.slug, side.name);
        if (href) agentLinks[side.slug] = href;
      }
    }
  }
  if (liveDoc?.live) {
    for (const side of [liveDoc.live.p1, liveDoc.live.p2]) {
      if (!agentLinks[side.slug]) {
        const href = resolveAgentHref(links, side.slug, side.name);
        if (href) agentLinks[side.slug] = href;
      }
    }
  }
  if (liveDoc?.smokeTesting && !agentLinks[liveDoc.smokeTesting.slug]) {
    const href = resolveAgentHref(links, liveDoc.smokeTesting.slug, liveDoc.smokeTesting.name);
    if (href) agentLinks[liveDoc.smokeTesting.slug] = href;
  }

  const historyRows = historyMatches.length === 0 ? (
    <tr className='empty-row'>
      <td colSpan={5} className='center muted'>No completed battles yet.</td>
    </tr>
  ) : (
    historyMatches.map(m => battlesUi.renderBattleHistoryRowPair({
      match: m,
      nowSeconds: nowSec,
      resolveHref: (slug, name, ladderHash) => resolveAgentHref(links, slug, name, ladderHash),
      ladderMeta,
    }))
  );

  const initialState: arena.LiveDocument = liveDoc
    ? {
      ...liveDoc,
      pageSize: liveDoc.pageSize ?? recentMatchesLimit,
      totalMatches: liveDoc.totalMatches ?? totalMatches,
      countsBySlot: liveDoc.countsBySlot ?? countsBySlot,
      historyEndpoint: liveDoc.historyEndpoint ?? '/api/battles.json',
      recentMatches: liveDoc.recentMatches,
    }
    : {
      updatedAt: nowSec,
      stale: false,
      pageSize: recentMatchesLimit,
      totalMatches,
      countsBySlot,
      historyEndpoint: '/api/battles.json',
      recentMatches,
    };

  const liveMatchWithLines =
    liveDoc && !liveDoc.stale && (liveDoc.live?.viewer?.lines.length ?? 0) > 0
      ? liveDoc.live
      : undefined;

  const matchmakingSnapshot = arena.buildMatchmakingSnapshot(db, {
    scheduler,
    resolveHref: (slug, name, ladder) =>
      resolveAgentHref(links, slug, name, arena.ladderKey(ladder)),
  });

  const content = String(
    <>
      <section id='live'>
        <div className='section-head'>
          <h2><a href='#live' className='subtle'>Live</a></h2>
        </div>
        <div className='live-panel' id='live-panel-wrap'>
          <div id='live-panel'>
            {renderLivePanelInner(liveDoc, nowSec, links, ladderMeta, {
              hidePickAging: Boolean(matchmakingSnapshot.pinnedLadderId),
            })}
          </div>
          <div
            className={`battle-viewer-wrap${liveMatchWithLines ? '' : ' hide'}`}
            id='battle-viewer-wrap'
          >
            <div className='viewer-wrap'>
              <iframe
                id='ps-viewer-frame'
                className='viewer-frame'
                src={liveMatchWithLines ? '/arena/viewer/' : undefined}
                title='Pokémon Showdown battle viewer'
                sandbox='allow-scripts'
              />
            </div>
          </div>
        </div>
      </section>
      {matchmaking.renderBattlesSection(matchmakingSnapshot, activeSlot)}
      <section id='history'>
        <div className='section-head'>
          <h2><a href='#history' className='subtle'>History</a></h2>
          <nav aria-label='Format filter'>
            <ul>
              <li>
                <input
                  type='radio'
                  name='bformat'
                  id='bf-all'
                  value='all'
                  checked={activeSlot === 'all'}
                />
                <label htmlFor='bf-all'>All</label>
              </li>
              {formatFilterItems}
            </ul>
          </nav>
        </div>
        <util.PaginatedTable
          id='battles-table'
          tbodyId='battles-tbody'
          head={(
            <tr>
              <th>Battle</th>
              <th>Player 1</th>
              <th>Player 2</th>
              <th className='center' title='2-game blind-pair outcome (Game 1 / Game 2)'>
                Result
              </th>
              <th className='num'>Completed</th>
            </tr>
          )}
          pager={{
            id: 'battles-pager',
            label: 'Battle history pagination',
            total: historyTotal,
            singular: 'battle',
            plural: 'battles',
            pageSize: recentMatchesLimit,
            prevLabel: '\u2190 Newer',
            nextLabel: 'Older \u2192',
            server: true,
          }}
        >
          {historyRows}
        </util.PaginatedTable>
      </section>
      <script id='battles-init' type='application/json'>
        {util.raw(util.safeJson({
          state: initialState,
          agentLinks,
          ladderMeta,
          restartBannerText: build.ARENA_RESTART_BANNER_TEXT,
          ...(matchmakingSnapshot.pinnedLadderId ? {hidePickAging: true} : {}),
          ...(activeLadder
            ? {initialLadderId: activeLadder.id, initialLadderTotal: historyTotal}
            : {}),
        }))}
      </script>
      <script>{util.raw(bundleClient('client-battles'))}</script>
    </>
  );

  return renderer.render({
    id: 'battles',
    title: 'Arena — Battles | pkmn.ai',
    description:
      'Watch live competitive Pokémon AI battles and browse completed match replays from the ' +
      'pkmn.ai Arena.',
    header: build.injectLiveBanner(
      build.header(<a href='/arena/' className='subtle'>Battles</a>),
      db.getRunningTournament(),
      Boolean(liveDoc && !liveDoc.stale && liveDoc.restarting)
    ),
    path: '/arena/battles/',
    style: ARENA_STYLE,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  });
}

const HUB_REDIRECT_ALIASES = [
  '/ladder',
  '/ladders',
  '/leaderboard',
  '/leaderboards',
  '/ranking',
  '/rankings',
  '/rating',
  '/ratings',
  '/tournament',
  '/tournaments',
  '/tour',
  '/tours',
  '/arena/ladder',
  '/arena/ladders',
  '/arena/leaderboard',
  '/arena/leaderboards',
  '/arena/ranking',
  '/arena/rankings',
  '/arena/rating',
  '/arena/ratings',
  '/arena/tournament',
  '/arena/tournaments',
  '/arena/tour',
  '/arena/tours',
];

const BATTLE_REDIRECT_ALIASES = [
  '/battles',
  '/battle',
  '/matches',
  '/match',
  '/games',
  '/game',
  '/arena/battle',
  '/arena/matches',
  '/arena/match',
  '/arena/games',
  '/arena/game',
];

const ASSET_EXT_RE = /\.[a-z0-9]{1,8}$/i;

// Dynamically serves all SQLite-backed Arena & Project HTML and `.json` surfaces (`/arena`,
// `/arena/ladders/*`, `/arena/battles`, `/arena/tournaments/*`, `/projects`, `/projects/:slug`)
// with `Cache-Control: no-cache` + stateless `ETag` (`304 Not Modified`).
export function register(app: polka.Polka, options: Options) {
  util.installHeadSupport(app);
  const {db, arena: arenaHandle} = options;
  const publicDir = options.publicDir ?? PUBLIC_DIR;
  const staticDir = options.staticDir ?? STATIC_DIR;
  const avatarsDir = options.avatarsDir ?? AVATARS_DIR;
  const recentMatchesLimit = util.TABLE_PAGE_SIZE;
  const getNowSec = options.now ?? (() => Math.floor(Date.now() / 1000));

  const renderer = build.renderer;

  const getLinks = (): AgentLinkContext => {
    const {meta, logoSizes} = loadProjectCatalog(staticDir);
    return {
      publicDir,
      projectMeta: meta,
      logoSizes,
      profileSlugs: new Set(db.getAllActiveAgents().map(a => a.slug)),
    };
  };

  const sendWithEtag = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: {body: string | Buffer; contentType: string; cacheControl?: string}
  ) => {
    const body = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
    const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
    const isHtml = opts.contentType.startsWith('text/html');
    const defaultCacheControl = isHtml && build.accountContext.getStore()?.authenticated
      ? 'private, no-cache'
      : 'no-cache';
    res.setHeader('Cache-Control', opts.cacheControl ?? defaultCacheControl);
    if (isHtml) res.setHeader('Vary', 'Cookie');
    res.setHeader('ETag', etag);
    if (opts.contentType === 'image/svg+xml') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    if (util.matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', opts.contentType);
    res.end(body);
  };

  const sendJsonNotFound = (res: http.ServerResponse, message = 'Not found.') => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({error: message}));
  };

  const sendHtmlNotFound = (res: http.ServerResponse) => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(build.renderErrorPage(404, db.getRunningTournament()));
  };

  const paramStr = (val: string | string[] | undefined): string => {
    const rawVal = typeof val === 'string' ? val : '';
    try {
      return decodeURIComponent(rawVal).trim();
    } catch {
      return rawVal.trim();
    }
  };

  for (const prefix of HUB_REDIRECT_ALIASES) {
    app.get(prefix, (_req, res) => {
      res.writeHead(301, {Location: '/arena/'});
      res.end();
    });
  }

  for (const prefix of BATTLE_REDIRECT_ALIASES) {
    app.get(prefix, (_req, res) => {
      res.writeHead(301, {Location: '/arena/battles/'});
      res.end();
    });
    app.get(`${prefix}.json`, (_req, res) => {
      res.writeHead(301, {Location: '/arena/battles.json'});
      res.end();
    });
  }

  const handleArenaHub = (req: http.IncomingMessage, res: http.ServerResponse, asJson: boolean) => {
    const nowSec = getNowSec();
    if (asJson) {
      const doc = buildStandingsDocument({db, publicDir, nowSec});
      sendWithEtag(req, res, {
        body: `${JSON.stringify(doc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }
    const state = arenaHandle.getState();
    sendWithEtag(req, res, {
      body: renderArenaHubHtml({
        db,
        renderer,
        links: getLinks(),
        staticDir,
        liveMatch: !state.stale ? state.live : undefined,
        restarting: !state.stale && state.restarting,
        nowSec,
      }),
      contentType: 'text/html; charset=utf-8',
    });
  };

  const SITEMAP_STATIC_PATHS = [
    '/',
    '/arena/',
    '/arena/battles/',
    '/arena/stats/',
    '/arena/survey/',
    '/projects/',
    '/research/',
    '/glossary/',
    '/arena/rules/',
    '/release/',
    '/concepts/',
    '/concepts/variants/',
  ];

  app.get('/sitemap.xml', (req, res) => {
    const paths = new Set<string>(SITEMAP_STATIC_PATHS);
    for (const ladder of db.getLadders()) {
      paths.add(arena.ladderHref(ladder));
    }
    for (const tournament of db.getTournaments()) {
      paths.add(`/arena/tournaments/${encodeURIComponent(tournament.id)}/`);
    }
    const agents = db.getAllActiveAgents().slice().sort((a, b) => a.slug.localeCompare(b.slug));
    for (const agent of agents) {
      paths.add(`/projects/${encodeURIComponent(agent.slug)}/`);
    }
    const urls = [...paths]
      .map(p => `  <url><loc>https://pkmn.ai${util.escapeHtml(p)}</loc></url>`)
      .join('\n');
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `${urls}\n` +
      '</urlset>\n';
    sendWithEtag(req, res, {
      body: xml,
      contentType: 'application/xml; charset=utf-8',
    });
  });

  app.get('/arena', (req, res) => handleArenaHub(req, res, false));
  app.get('/arena.json', (req, res) => handleArenaHub(req, res, true));
  app.get('/arena/index.json', (req, res) => handleArenaHub(req, res, true));

  const handleBattles = (req: http.IncomingMessage, res: http.ServerResponse, asJson: boolean) => {
    const nowSec = getNowSec();
    const liveDoc = arenaHandle.getLiveDocument(nowSec);
    if (asJson) {
      sendWithEtag(req, res, {
        body: `${JSON.stringify(liveDoc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }
    const parsedUrl = new URL(req.url ?? '/arena/battles/', 'http://localhost');
    const initialSlot = parsedUrl.searchParams.get('slot')?.trim().toLowerCase() || undefined;
    const initialLadderId = parsedUrl.searchParams.get('ladder')?.trim() || undefined;
    const state = arenaHandle.getState();
    sendWithEtag(req, res, {
      body: renderBattlesPage({
        db,
        renderer,
        links: getLinks(),
        liveDoc,
        scheduler: !state.stale ? state.scheduler : undefined,
        recentMatchesLimit,
        nowSec,
        initialSlot,
        initialLadderId,
      }),
      contentType: 'text/html; charset=utf-8',
    });
  };

  app.get('/arena/battles', (req, res) => handleBattles(req, res, false));
  app.get('/arena/battles.json', (req, res) => handleBattles(req, res, true));
  app.get('/arena/battles/index.json', (req, res) => handleBattles(req, res, true));

  const handleStats = (req: http.IncomingMessage, res: http.ServerResponse, asJson: boolean) => {
    const nowSec = getNowSec();
    const links = getLinks();
    const data = stats.computeArena({
      db,
      resolveHref: (slug, name, ladder) =>
        resolveAgentHref(links, slug, name, ladder ? arena.ladderKey(ladder) : undefined),
      nowSeconds: nowSec,
    });
    if (asJson) {
      sendWithEtag(req, res, {
        body: `${JSON.stringify(data, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }
    const state = arenaHandle.getState();
    sendWithEtag(req, res, {
      body: stats.renderArenaPage({
        data,
        renderer,
        style: ARENA_STYLE,
        liveTournament: db.getRunningTournament(),
        restarting: !state.stale && state.restarting,
      }),
      contentType: 'text/html; charset=utf-8',
    });
  };

  app.get('/arena/stats', (req, res) => handleStats(req, res, false));
  app.get('/arena/stats.json', (req, res) => handleStats(req, res, true));
  app.get('/arena/stats/index.json', (req, res) => handleStats(req, res, true));

  app.get('/arena/ladders/:id/teams.json', (req, res) => {
    const id = paramStr(req.params.id);
    const ladder = db.getLadder(id);
    if (!arena.isPoolsLadderPublic(ladder)) {
      sendJsonNotFound(res, `Published teams.json is not available for "${id}".`);
      return;
    }
    sendWithEtag(req, res, {
      body: `${JSON.stringify(buildLadderTeamsDocument(db, ladder!), undefined, 2)}\n`,
      contentType: 'application/json; charset=utf-8',
    });
  });

  const handleLadder = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawKey: string,
    forceJson: boolean
  ) => {
    const isJson = forceJson || rawKey.endsWith('.json');
    const key = rawKey.endsWith('.json') ? rawKey.slice(0, -5) : rawKey;
    if (!key) {
      if (isJson) sendJsonNotFound(res);
      else sendHtmlNotFound(res);
      return;
    }
    const allLadders = db.getLadders();
    const currentLadders = db.getCurrentLadders();
    const currentLadder = currentLadders.find(l => l.slot === key);
    const pastLadder = !currentLadder
      ? allLadders.find(l => l.id === key && (l.status === 'settling' || l.status === 'archived'))
      : undefined;
    const ladder = currentLadder ?? pastLadder;
    if (!ladder) {
      if (isJson) sendJsonNotFound(res, `Unknown ladder "${key}".`);
      else sendHtmlNotFound(res);
      return;
    }
    if (isJson) {
      const doc = buildLadderDocument({
        ladder,
        urlKey: key,
        db,
        publicDir,
        links: getLinks(),
        nowSec: getNowSec(),
      });
      sendWithEtag(req, res, {
        body: `${JSON.stringify(doc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }
    const state = arenaHandle.getState();
    sendWithEtag(req, res, {
      body: renderLadderHtml({
        ladder,
        currentLadders,
        allLadders,
        urlKey: key,
        db,
        renderer,
        links: getLinks(),
        liveMatch: !state.stale ? state.live : undefined,
        scheduler: !state.stale ? state.scheduler : undefined,
        restarting: !state.stale && state.restarting,
        nowSec: getNowSec(),
      }),
      contentType: 'text/html; charset=utf-8',
    });
  };

  const serveBattleLogFile = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    subdir: 'ladders' | 'tournaments',
    rawId: string,
    rawFile: string
  ) => {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rawId) ||
      rawId.includes('..') ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.log\.json$/.test(rawFile) ||
      rawFile.includes('..')
    ) {
      sendHtmlNotFound(res);
      return;
    }
    if (subdir === 'ladders') {
      const ladder = db.getLadder(rawId);
      if (!arena.isLadderPublic(ladder)) {
        sendHtmlNotFound(res);
        return;
      }
      if (ladder?.team === 'pools') {
        arena.promotePoolsLogs(publicDir, ladder.id);
      }
    } else if (!db.getTournament(rawId)) {
      sendHtmlNotFound(res);
      return;
    }
    const logPath = path.join(publicDir, 'arena', subdir, rawId, rawFile);
    if (!fs.existsSync(logPath)) {
      sendHtmlNotFound(res);
      return;
    }
    const rawText = fs.readFileSync(logPath, 'utf8');
    const side = new URL(req.url ?? '/', 'http://localhost').searchParams.get('side');
    if (side === 'both') {
      const lines = arena.extractBattleLogLines(rawText);
      const {p1Lines, p2Lines} = arena.extractPerspectiveLogs(lines);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(JSON.stringify({lines, p1Lines, p2Lines}));
      return;
    }
    if (side === 'p1' || side === 'p2') {
      const lines = arena.extractBattleLogLines(rawText);
      const {p1Lines, p2Lines} = arena.extractPerspectiveLogs(lines);
      const chosen = side === 'p2' ? p2Lines : p1Lines;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(`${chosen.join('\n')}\n`);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(rawText);
  };

  app.get('/arena/ladders/:key/index.json', (req, res) => {
    handleLadder(req, res, paramStr(req.params.key), true);
  });
  app.get('/arena/ladders/:id/:file', (req, res) => {
    serveBattleLogFile(req, res, 'ladders', paramStr(req.params.id), paramStr(req.params.file));
  });
  app.get('/arena/ladders/:key', (req, res) => {
    handleLadder(req, res, paramStr(req.params.key), false);
  });

  const handleTournament = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    forceJson: boolean
  ) => {
    const isJson = forceJson || rawId.endsWith('.json');
    const id = rawId.endsWith('.json') ? rawId.slice(0, -5) : rawId;
    const tournament = id ? db.getTournament(id) : undefined;
    if (!tournament) {
      if (isJson) sendJsonNotFound(res, `Unknown tournament "${id}".`);
      else sendHtmlNotFound(res);
      return;
    }
    if (isJson) {
      const doc = arena.buildTournamentDocument(db, publicDir, tournament, 10_000);
      sendWithEtag(req, res, {
        body: `${JSON.stringify(doc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }
    const state = arenaHandle.getState();
    sendWithEtag(req, res, {
      body: tournaments.renderTournamentPage({
        db,
        renderer,
        tournament,
        links: getLinks(),
        staticDir,
        tournamentBroadcast: arenaHandle.getTournamentBroadcast(tournament.id),
        liveTournament: db.getRunningTournament(),
        arenaRestarting: !state.stale && state.restarting,
        nowSec: getNowSec(),
      }).html,
      contentType: 'text/html; charset=utf-8',
    });
  };

  app.get('/arena/tournaments/:id/index.json', (req, res) => {
    handleTournament(req, res, paramStr(req.params.id), true);
  });
  app.get('/arena/tournaments/:id/:file', (req, res) => {
    serveBattleLogFile(req, res, 'tournaments', paramStr(req.params.id), paramStr(req.params.file));
  });
  app.get('/arena/tournaments/:id', (req, res) => {
    handleTournament(req, res, paramStr(req.params.id), false);
  });

  // `/projects` is a static-YAML-backed directory page (augmented with Arena badges), so per
  // repository rules it must NEVER expose `/projects.json` or `/projects/index.json` (only
  // database-backed `/projects/:slug.json` is exposed).
  app.get('/projects.json', (_req, res) => sendJsonNotFound(res));
  app.get('/projects/index.json', (_req, res) => sendJsonNotFound(res));

  app.get('/projects', (req, res) => {
    const summaries = db.getProjectArenaSummaries();
    const arenaByName = new Map<string, projects.ArenaInfo>();
    for (const s of summaries) {
      arenaByName.set(s.name, {
        slug: s.slug,
        profileHref: `/projects/${encodeURIComponent(s.slug)}/`,
        bestRank: s.bestRank,
        bestElo: s.bestElo,
        ladders: s.ladders.map(b => ({
          slot: b.slot,
          name: b.ladderName,
          rank: b.rank,
          provisional: b.provisional,
        })),
      });
    }
    const projectsPage = projects.page(staticDir, arenaByName);
    sendWithEtag(req, res, {
      body: renderer.render({
        id: 'projects',
        ...projectsPage,
        header: build.injectLiveBanner(projectsPage.header, db.getRunningTournament()),
        script: bundleClient('client-projects'),
      }),
      contentType: 'text/html; charset=utf-8',
    });
  });

  const handleProjectProfile = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawParam: string,
    forceJson: boolean
  ) => {
    if (!rawParam) {
      if (forceJson) sendJsonNotFound(res);
      else sendHtmlNotFound(res);
      return;
    }

    const isJson = forceJson || rawParam.endsWith('.json');
    if (isJson) {
      const slug = rawParam.endsWith('.json') ? rawParam.slice(0, -5) : rawParam;
      const agent = db.getAgentBySlug(slug);
      if (!agent || agent.status === 'disabled') {
        sendJsonNotFound(res, `Unknown Arena agent "${slug}".`);
        return;
      }
      const doc = profile.buildAgentProfileDocument({db, agent, links: getLinks(), avatarsDir});
      sendWithEtag(req, res, {
        body: `${JSON.stringify(doc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }

    // Fallback for agent logo assets (`/projects/<slug>.<ext>`) when running without Nginx
    // (local dev / tests); production Nginx serves built files from `public/projects/` directly.
    const dot = rawParam.lastIndexOf('.');
    if (dot > 0) {
      const logoAgent = db.getAgentBySlug(rawParam.slice(0, dot));
      if (logoAgent && logoAgent.status !== 'disabled') {
        const logo = profile.resolveAgentLogo(logoAgent, avatarsDir);
        if (logo?.fileName === rawParam) {
          const query = (req.url ?? '').split('?', 2)[1];
          const v = query ? new URLSearchParams(query).get('v') : undefined;
          const cacheControl = v === logo.hash
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=604800';
          sendWithEtag(req, res, {
            body: fs.readFileSync(logo.filePath),
            contentType: logo.contentType,
            cacheControl,
          });
          return;
        }
      }
    }

    const agent = db.getAgentBySlug(rawParam);
    if (agent && agent.status !== 'disabled') {
      sendWithEtag(req, res, {
        body: profile.renderAgentProfileHtml({
          db,
          renderer,
          agent,
          links: getLinks(),
          avatarsDir,
          liveTournament: db.getRunningTournament(),
          wikiHref: options.wiki?.getVisibleProjectWikiHref(agent.name, req),
          nowSec: getNowSec(),
        }),
        contentType: 'text/html; charset=utf-8',
      });
      return;
    }

    if (ASSET_EXT_RE.test(rawParam)) {
      sendHtmlNotFound(res);
      return;
    }

    res.writeHead(302, {Location: `/projects/#${encodeURIComponent(rawParam)}`});
    res.end();
  };

  app.get('/projects/:slug/compare.json', (req, res) => {
    const slug = paramStr(req.params.slug);
    const agent = db.getAgentBySlug(slug);
    if (!agent || agent.status === 'disabled') {
      sendJsonNotFound(res, `Unknown Arena agent "${slug}".`);
      return;
    }
    const url = new URL(req.url ?? '', 'http://localhost');
    const ladderKey = (url.searchParams.get('ladder') ?? '').trim();
    const rawTarget = (url.searchParams.get('target') ?? '').trim();
    const targetVersionId = /^\d+$/.test(rawTarget) ? Number(rawTarget) : Number.NaN;
    if (!ladderKey || !Number.isSafeInteger(targetVersionId) || targetVersionId <= 0) {
      sendJsonNotFound(res, 'Missing or invalid compare parameters.');
      return;
    }
    const payload = profile.buildAgentProfileComparePayload({
      db,
      agent,
      ladderKey,
      targetVersionId,
      links: getLinks(),
    });
    if (!payload) {
      sendJsonNotFound(res, `Unknown compare target for "${slug}".`);
      return;
    }
    sendWithEtag(req, res, {
      body: JSON.stringify(payload),
      contentType: 'application/json; charset=utf-8',
    });
  });

  app.get('/projects/:slug/ladders/:key', (req, res) => {
    const slug = paramStr(req.params.slug);
    const rawKey = paramStr(req.params.key);
    if (!rawKey.endsWith('.json')) {
      sendHtmlNotFound(res);
      return;
    }
    const ladderKey = rawKey.slice(0, -5);
    const agent = db.getAgentBySlug(slug);
    if (!agent || agent.status === 'disabled') {
      sendJsonNotFound(res, `Unknown Arena agent "${slug}".`);
      return;
    }
    const payload = profile.buildAgentProfileLadderPayload({
      db,
      agent,
      ladderKey,
      links: getLinks(),
      nowSec: getNowSec(),
    });
    if (!payload) {
      sendJsonNotFound(res, `Unknown ladder "${ladderKey}" for agent "${slug}".`);
      return;
    }
    sendWithEtag(req, res, {
      body: JSON.stringify(payload),
      contentType: 'application/json; charset=utf-8',
    });
  });

  app.get('/projects/:slug/index.json', (req, res) => {
    handleProjectProfile(req, res, paramStr(req.params.slug), true);
  });
  app.get('/projects/:param', (req, res) => {
    handleProjectProfile(req, res, paramStr(req.params.param), false);
  });
}
