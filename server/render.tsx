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
import * as historyChart from '../static/ui/history-chart';
import * as util from '../static/util';
import {getDex, hashTeam} from '../teams';

import * as arena from './arena';
import * as badges from './badges';
import {bundleClient} from './bundle';
import * as matchmaking from './matchmaking';
import * as profile from './profile';
import * as ratings from './ratings';
import * as stats from './stats';
import * as teams from './teams';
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
  ladderHash?: string,
  version?: string
): string | undefined {
  const {projectMeta, profileSlugs} = links;
  if (profileSlugs?.has(slug)) {
    const query = version ? `?v=${encodeURIComponent(version)}` : '';
    const hash = ladderHash ?? links.ladderHash;
    const suffix = hash ? `#${encodeURIComponent(hash.toLowerCase())}` : '';
    return `/projects/${encodeURIComponent(slug)}/${query}${suffix}`;
  }
  const meta = projectMeta.get(name);
  if (meta) {
    return `/projects/#${meta.id}`;
  }
  return undefined;
}

const renderAgentLink = fmt.renderAgentLink;

export const formatRelativeTime = fmt.formatRelativeTime;

export const formatShortDay = historyChart.formatShortDay;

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
  const longest =
    `Longest: ${s.maxUnbeatenStreak} unbeaten / ${s.maxWinlessStreak} winless · ` +
    `${s.maxWinStreak}W / ${s.maxLossStreak}L`;
  if (
    s.currentWinStreak === 0 &&
    s.currentLossStreak === 0 &&
    s.currentUnbeatenStreak === 0 &&
    s.currentWinlessStreak === 0
  ) {
    return longest;
  }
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
  return `Current: ${cur}${run}\n${longest}`;
}

// Relative display and sort weight of an outright win/loss streak vs. an unbeaten/winless run:
// in 2-game matches an even matchup has P(W)=1/4 vs. P(U)=3/4 (ln 4 / ln(4/3) ≈ 4.82), so U/S
// overtakes W/L once the unbeaten/winless run reaches 4x the outright streak (e.g. U20 over W5).
const WIN_STREAK_WEIGHT = 4;

export function computeStreakDisplay(s: StreakDisplayInput): {
  text: string;
  node: util.Child;
  title?: string;
  sortVal: number;
} {
  const title = formatStreakTooltip(s);
  if (s.currentWinStreak >= 1) {
    if (s.currentUnbeatenStreak >= WIN_STREAK_WEIGHT * s.currentWinStreak) {
      const t = `U${s.currentUnbeatenStreak}`;
      return {
        text: t,
        node: <span className='yes'>{t}</span>,
        title,
        sortVal: 2 * s.currentUnbeatenStreak,
      };
    }
    const t = `W${s.currentWinStreak}`;
    const sortVal = 2 * WIN_STREAK_WEIGHT * s.currentWinStreak - 1;
    return {
      text: t,
      node: s.currentWinStreak >= 3 ? <span className='yes'>{t}</span> : t,
      title,
      sortVal,
    };
  }
  if (s.currentLossStreak >= 1) {
    if (s.currentWinlessStreak >= WIN_STREAK_WEIGHT * s.currentLossStreak) {
      const t = `S${s.currentWinlessStreak}`;
      return {
        text: t,
        node: <span className='no'>{t}</span>,
        title,
        sortVal: -2 * s.currentWinlessStreak,
      };
    }
    const t = `L${s.currentLossStreak}`;
    const sortVal = -(2 * WIN_STREAK_WEIGHT * s.currentLossStreak - 1);
    return {
      text: t,
      node: s.currentLossStreak >= 3 ? <span className='no'>{t}</span> : t,
      title,
      sortVal,
    };
  }
  if (s.currentUnbeatenStreak > s.currentWinlessStreak) {
    const t = `U${s.currentUnbeatenStreak}`;
    return {
      text: t,
      node: s.currentUnbeatenStreak >= 3 ? <span className='yes'>{t}</span> : t,
      title,
      sortVal: 2 * s.currentUnbeatenStreak,
    };
  }
  if (s.currentWinlessStreak > s.currentUnbeatenStreak) {
    const t = `S${s.currentWinlessStreak}`;
    return {
      text: t,
      node: s.currentWinlessStreak >= 3 ? <span className='no'>{t}</span> : t,
      title,
      sortVal: -2 * s.currentWinlessStreak,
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
  const total = counts.ww + counts.wt + counts.split + counts.tl + counts.ll;
  return (
    `${total} ${total === 1 ? 'match' : 'matches'} (` +
    `W: ${counts.ww} WW, ${counts.wt} WT/TW · ` +
    `T: ${counts.split} WL/LW/TT · ` +
    `L: ${counts.ll} LL, ${counts.tl} TL/LT)`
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

export const estimateHistoryLabelWidth = historyChart.estimateLabelWidth;
export type EloAxis = historyChart.EloAxis;
export const computeEloAxis = historyChart.computeEloAxis;
export type ConfidenceBandPoint = historyChart.ConfidenceBandPoint;
export const renderConfidenceBand = historyChart.renderConfidenceBand;
export const renderSeasonDividers = historyChart.renderSeasonDividers;

const DAY_SECONDS = 86_400;
const MAX_CHART_POINTS = 96;
// Hide early low-match, high-uncertainty snapshots (~1–15 matches) from rating history charts so
// noisy initial spikes do not distort the Y-axis or curves before ratings stabilize (SE <= 60).
export const HISTORY_PLOT_MAX_SE = 60;

export function isPlottableHistorySe(se: number, rankCurrent?: number): boolean {
  return rankCurrent !== undefined || se <= HISTORY_PLOT_MAX_SE;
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
): {node: util.Child; isEmpty: boolean; spec?: historyChart.Spec} {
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

  const agentCounts = new Map<number, number>();
  for (const item of selected) {
    agentCounts.set(item.entry.agentId, (agentCounts.get(item.entry.agentId) ?? 0) + 1);
  }

  const multiSeasonSpec = isSlotHistory && earliestBucketByLadder.size > 1;
  const series: historyChart.SeriesSpec[] = [];
  for (let aIdx = 0; aIdx < selected.length; aIdx++) {
    const item = selected[aIdx];
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const pts = seriesByKey.get(key) ?? [];
    if (pts.length === 0) continue;
    const hasDupAgent = !stitchByAgent && (agentCounts.get(e.agentId) ?? 0) > 1;
    const displayName = truncateHistoryLabel(e.agentName, hasDupAgent ? 10 : 14);
    const versionSuffix = hasDupAgent ? ` ${truncateHistoryLabel(e.version, 6)}` : '';
    series.push({
      displayName,
      versionSuffix,
      color: SERIES_COLORS[aIdx % SERIES_COLORS.length],
      bold: aIdx <= 1,
      retired: !isArchived && item.isRetired,
      points: pts.map(pt => ({
        ...(multiSeasonSpec ? {ladderId: pt.ladderId} : {}),
        bucketAt: pt.bucketAt,
        ...(stitchByAgent ? {versionId: pt.versionId, version: pt.version} : {}),
        elo: Math.round(pt.elo * 10) / 10,
        se: Math.round(pt.se * 10) / 10,
        provisional: pt.provisional,
      })),
    });
  }

  const seasons: historyChart.SeasonSpec[] | undefined =
    multiSeasonSpec
      ? [...earliestBucketByLadder.entries()].map(([lid, earliestBucket]) => {
        const s = seasonById.get(lid);
        return {
          id: lid,
          name: s?.name ?? lid,
          earliestBucket,
          latestBucket: latestBucketByLadder.get(lid) ?? earliestBucket,
          startBucket: s ? snapshotBucketAt(s.createdAt) : undefined,
        };
      })
      : undefined;

  const spec: historyChart.Spec = {
    ladderId: ladder.id,
    mode,
    ariaLabel: `${ladder.name} Top Agent Rating History`,
    minBucket,
    maxBucket,
    nowBucket,
    allBuckets,
    showTime,
    isArchived,
    stitchByAgent,
    series,
    seasons,
  };

  return {
    node: historyChart.renderNode(spec),
    isEmpty: false,
    spec,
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
    const rowHref = resolveAgentHref(
      links,
      rowEntry.agentSlug,
      rowEntry.agentName,
      undefined,
      rowEntry.version
    );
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
      const tip = `${formatMatchRecordTooltip(counts)}${losPart}`;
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
        ? (slug, name, _ladder, version) =>
          resolveAgentHref(links, slug, name, arena.ladderKey(l), version)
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

function formatLadderDescriptionLabel(
  ladder: Pick<db.LadderRow, 'slot' | 'name' | 'format'>
): string {
  const fullName = arena.formatLadderFullName(ladder);
  const knownFormat = FORMAT_TITLES[ladder.format];
  if (fullName.includes('(')) {
    return knownFormat ?? `${fullName} — ${ladder.format}`;
  }
  return `${fullName} (${knownFormat ?? ladder.format})`;
}

function describeLadder(
  ladder: Pick<db.LadderRow, 'slot' | 'name' | 'format' | 'status'>,
  entries: readonly db.LeaderboardEntryView[],
  classified: readonly arena.ClassifiedLadderEntry[]
): string {
  const label = formatLadderDescriptionLabel(ladder);
  const ranked = classified.filter(c => c.isRankedPrimary);
  const leader = ranked[0]?.entry;
  if (ladder.status === 'archived') {
    if (leader) {
      const noun = ranked.length === 1 ? 'agent' : 'agents';
      return (
        `Final standings in the ${label} competitive Pokémon AI ladder for Pokémon Showdown ` +
        `bots on pkmn.ai: ${ranked.length} ranked ${noun}, won by ${leader.agentName} ` +
        `(${Math.round(leader.elo)} Elo).`
      );
    }
    return (
      `Final standings and match history from the archived ${label} competitive Pokémon AI ` +
      'ladder for Pokémon Showdown bots on pkmn.ai.'
    );
  }
  if (ladder.status === 'upcoming') {
    const entrantIds = new Set(
      entries
        .filter(e => e.role === 'champion' || e.role === 'challenger')
        .map(e => e.agentId)
    );
    if (entrantIds.size > 0) {
      const noun = entrantIds.size === 1 ? 'agent' : 'agents';
      return (
        `Upcoming ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on pkmn.ai: ` +
        `${entrantIds.size} ${noun} entered ahead of matchmaking.`
      );
    }
    return (
      `Upcoming ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on pkmn.ai — ` +
      'accepting entries before matchmaking begins.'
    );
  }
  const prefix = ladder.status === 'settling' ? 'Settling standings' : 'Live standings';
  if (leader) {
    const noun = ranked.length === 1 ? 'agent' : 'agents';
    return (
      `${prefix} in the ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on ` +
      `pkmn.ai: ${ranked.length} ranked ${noun} led by ${leader.agentName} ` +
      `(${Math.round(leader.elo)} Elo).`
    );
  }
  return (
    `${prefix}, ratings, and match history from the ${label} competitive Pokémon AI ladder for ` +
    'Pokémon Showdown bots on pkmn.ai.'
  );
}

const SEASON_STORAGE_KEY = 'pkmn-ladder-seasons';

// Applied in `<head>` on canonical slot pages (`/arena/ladders/<slot>/`) with multiple seasons
// so returning visitors jump directly to their chosen ruleset before first paint. Skips
// `back_forward` navigations to avoid Back-button traps, and clears non-archived choices once
// that season archives so visitors land on the newly active ruleset.
function buildSeasonRedirectScript(
  slot: db.LadderSlot,
  currentLadderId: string,
  slotSeasons: readonly db.LadderRow[]
): string | undefined {
  const targets: Record<string, {href: string; status: db.LadderStatus}> = {};
  for (const s of slotSeasons) {
    if (s.id === currentLadderId) continue;
    targets[s.id] = {href: arena.ladderHref(s), status: s.status};
  }
  if (Object.keys(targets).length === 0) return undefined;
  const cfg = util.safeJson({slot, targets});
  return (
    '(function(){try{' +
    'var n=window.performance&&performance.getEntriesByType&&' +
    "performance.getEntriesByType('navigation')[0];" +
    "if(n&&n.type==='back_forward')return;" +
    `var c=${cfg};` +
    `var k='${SEASON_STORAGE_KEY}';` +
    'var r=localStorage.getItem(k);if(!r)return;' +
    'var m=JSON.parse(r);if(!m||typeof m!=="object"||Array.isArray(m))return;' +
    'var e=Object.prototype.hasOwnProperty.call(m,c.slot)?m[c.slot]:null;' +
    'if(!e||typeof e!=="object"||typeof e.id!=="string")return;' +
    'var t=Object.prototype.hasOwnProperty.call(c.targets,e.id)?c.targets[e.id]:null;' +
    "if(!t||(e.status!=='archived'&&t.status==='archived')){" +
    'delete m[c.slot];' +
    'if(Object.keys(m).length)localStorage.setItem(k,JSON.stringify(m));' +
    'else localStorage.removeItem(k);' +
    'return;}' +
    'window.location.replace(t.href+window.location.search+window.location.hash);' +
    '}catch(x){}})();'
  );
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
          const href = resolveAgentHref(links, e.agentSlug, e.agentName, undefined, e.version);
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
        rankCell = (
          <td
            className='muted'
            data-secondary-anchor={e.isAnchor ? 'true' : undefined}
            title={`Secondary active version${anchorNote}`}
          >
            —
          </td>
        );
      } else {
        rankCell = <td className='muted'>—</td>;
      }

      const href = resolveAgentHref(links, e.agentSlug, e.agentName, undefined, e.version);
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
      const eloCell = e.isAnchor && e.matches > 0 ? (
        <td className='num'>
          <input
            id='anchor-elo'
            className={isRankedPrimary ? 'anchor-elo-input anchor-ranked' : 'anchor-elo-input'}
            type='number'
            inputMode='numeric'
            min={String(historyChart.MIN_ANCHOR_ELO)}
            max={String(historyChart.MAX_ANCHOR_ELO)}
            step='1'
            value={String(eloRounded)}
            aria-label='Anchor Elo'
          />{' '}
          <span className='muted'>±{ci95}</span>
        </td>
      ) : (
        <td className='num'>
          {isRankedPrimary
            ? <strong className='elo-val'>{eloRounded}</strong>
            : <span className='elo-val'>{eloRounded}</span>}{' '}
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
          data-elo={String(e.elo)}
          data-se={String(e.se)}
          data-gxe={e.gxe.toFixed(1)}
          data-matches={String(e.matches)}
          data-anchor={e.isAnchor ? 'true' : undefined}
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

    const thGxe = 'Expected win percentage against active ladder field (RD 130)';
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
            <th id='th-gxe' className='num' title={thGxe}>GXE</th>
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

  const isLadderLive = isLadderLiveMatch(l, liveMatch);
  const canBeLive = l.status === 'active' || l.status === 'settling';
  const ladderLiveNote: util.Child = canBeLive ? (
    <p
      id='ladder-live'
      data-ladder-id={l.id}
      className={isLadderLive && liveMatch ? 'ladder-live' : 'ladder-live hide'}
    >
      {isLadderLive && liveMatch ? (
        <>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>{' '}
          <a href='/arena/battles/' className='subtle'>
            {liveMatch.p1.name} vs. {liveMatch.p2.name}
          </a>
        </>
      ) : undefined}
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
            <a
              href={arena.ladderHref(upcomingSibling)}
              data-season-id={upcomingSibling.id}
              data-season-status={upcomingSibling.status}
            >
              {upcomingSibling.name}
            </a>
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
            <a
              href={arena.ladderHref(upcomingSibling)}
              data-season-id={upcomingSibling.id}
              data-season-status={upcomingSibling.status}
            >
              {upcomingSibling.name}
            </a>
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
              <a
                href={arena.ladderHref(settlingSibling)}
                data-season-id={settlingSibling.id}
                data-season-status={settlingSibling.status}
              >
                {settlingSibling.name}
              </a>
            </>
          ) : (
            <>
              {' · expected to open after '}
              <a
                href={arena.ladderHref(settlingSibling)}
                data-season-id={settlingSibling.id}
                data-season-status={settlingSibling.status}
              >
                {settlingSibling.name}
              </a>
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

  const hasAnchor = !isUpcoming && entries.some(e => e.isAnchor && e.matches > 0);
  const psRefs: historyChart.PsLadderReference[] = hasAnchor
    ? db.getPsLadders(l.id).map(row => ({
      rank: row.rank,
      format: row.format,
      elo: row.elo,
      rpr: row.rpr,
      gxe: row.gxe,
      username: row.username,
      fetchedAt: row.fetchedAt,
    }))
    : [];
  const historyPayload = hasAnchor
    ? {
      psRefs: psRefs.length > 0 ? psRefs : undefined,
      history: {
        active: historyByMode.active.spec,
        best: historyByMode.best.spec,
        all: historyByMode.all.spec,
      },
    }
    : undefined;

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
        <select
          id='season-select'
          className='min-select'
          aria-label='Ruleset'
          data-slot={l.slot}
        >
          {slotSeasons.map(s => (
            <option
              value={arena.ladderHref(s)}
              data-ladder-id={s.id}
              data-status={s.status}
              selected={s.id === l.id}
            >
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
            resolveHref: (slug, name, _ladder, version) =>
              resolveAgentHref(links, slug, name, undefined, version),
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
            resolveHref: (slug, name, _ladder, version) =>
              resolveAgentHref(links, slug, name, undefined, version),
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
      {hasAnchor && (
        <div
          id='anchor-elo-menu'
          className='anchor-elo-menu hide'
          role='listbox'
          aria-label='Anchor Elo presets'
        >
          <button
            type='button'
            className='anchor-preset active'
            role='option'
            aria-selected='true'
            data-anchor-preset={String(historyChart.ARENA_ANCHOR_ELO)}
            data-anchor-mode='arena'
          >
            <span>Arena</span>
            <span className='num muted'>{historyChart.ARENA_ANCHOR_ELO}</span>
          </button>
          {psRefs.map(ref => (
            <button
              type='button'
              className='anchor-preset'
              role='option'
              aria-selected='false'
              data-anchor-preset={String(Math.round(ref.elo))}
              data-anchor-rank={String(ref.rank)}
              title={
                `Pokémon Showdown ${ref.format} #${ref.rank} human: ${ref.username} ` +
                `(${ref.gxe.toFixed(1)}% GXE` +
                `${ref.fetchedAt ? `, ${fmt.formatUtcDate(ref.fetchedAt)}` : ''})`
              }
            >
              <span>PS #{ref.rank}</span>
              <span className='num muted'>{Math.round(ref.elo)}</span>
            </button>
          ))}
        </div>
      )}
      {historyPayload && (
        <script id='ladder-history-data' type='application/json'>
          {util.raw(util.safeJson(historyPayload))}
        </script>
      )}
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
  const headScript = urlKey === l.slot && multiSeason
    ? buildSeasonRedirectScript(l.slot, l.id, slotSeasons)
    : undefined;
  return renderer.render({
    id: 'leaderboard',
    title: `Arena — ${fullLadderName} | pkmn.ai`,
    description: describeLadder(l, entries, classified),
    header: ladderHeader,
    path: `/arena/ladders/${urlKey}/`,
    style: ARENA_STYLE,
    headScript,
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

function isLadderLiveMatch(
  ladder: Pick<db.LadderRow, 'id' | 'slot' | 'status'>,
  liveMatch?: arena.LiveMatch
): boolean {
  return ladder.status !== 'upcoming' && ladder.status !== 'archived' &&
    liveMatch !== undefined &&
    (liveMatch.ladderId ? liveMatch.ladderId === ladder.id : liveMatch.slot === ladder.slot);
}

function formatSeasonShortName(ladder: {slot: db.LadderSlot; name: string}): string {
  const clean = ladder.name.trim();
  if (!clean) return ladder.slot.toUpperCase();
  const paren = new RegExp(`^${ladder.slot}\\s*\\((.+)\\)$`, 'i').exec(clean);
  if (paren) return paren[1].trim();
  return clean;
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
      const wHref =
        `/projects/${encodeURIComponent(w.slug)}/?v=${encodeURIComponent(w.version)}#${wHash}`;
      leaderCell = (
        <td className='hub-leader'>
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
      leaderCell = <td className='hub-leader muted'>{stateLabel}</td>;
    }

    const isLive = isLadderLiveMatch(l, liveMatch);
    const slotPastLive = slotPast.some(past => isLadderLiveMatch(past, liveMatch));
    const lastTs = l.status !== 'upcoming' ? matchBoundsByLadder.get(l.id)?.lastAt : undefined;
    let lastCell: util.Child = <td className='num muted' data-hub-last=''>—</td>;
    if (isLive) {
      lastCell = (
        <td className='num' data-hub-last='' data-last-ts={lastTs}>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>
        </td>
      );
    } else if (lastTs !== undefined) {
      lastCell = (
        <td
          className='num muted'
          data-hub-last=''
          data-last-ts={lastTs}
          data-ts={lastTs}
          {...util.localizedTitle([{epoch: lastTs}])}
        >
          {formatRelativeTime(nowSec, lastTs)}
        </td>
      );
    }

    ladderSummaryRows.push(
      <tr
        className={hasPast ? (slotPastLive ? 'battle-row expanded' : 'battle-row') : undefined}
        data-ladder-id={l.id}
        data-ladder-status={l.status}
        data-slot={hasPast ? l.slot : undefined}
        data-auto-expanded={hasPast && slotPastLive ? '1' : undefined}
        tabIndex={hasPast ? 0 : undefined}
        aria-expanded={hasPast ? (slotPastLive ? 'true' : 'false') : undefined}
      >
        {ladderCell}
        {leaderCell}
        <td className='num'>{(summary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
        <td className='num' data-hub-matches=''>
          {(summary?.matchCount ?? 0).toLocaleString('en-US')}
        </td>
        {lastCell}
      </tr>
    );

    for (const past of slotPast) {
      const pastSummary = hubSummaries.get(past.id);
      const pastHref = `/arena/ladders/${encodeURIComponent(past.id)}/`;
      const pastFmtTitle = FORMAT_TITLES[past.format] ?? past.format;
      const pastW = pastSummary?.top1;
      const pastWHash = encodeURIComponent(arena.ladderKey(past).toLowerCase());
      const pastLeaderCell = pastW ? (
        <td className='hub-leader'>
          {renderAgentLink(
            pastW.name,
            `/projects/${encodeURIComponent(pastW.slug)}/` +
              `?v=${encodeURIComponent(pastW.version)}#${pastWHash}`,
            true
          )}{' '}
          <code className='muted'>{pastW.version}</code>
        </td>
      ) : (
        <td className='hub-leader muted'>—</td>
      );
      const pastIsLive = isLadderLiveMatch(past, liveMatch);
      const pastLastTs = matchBoundsByLadder.get(past.id)?.lastAt;
      const pastLastCell = pastIsLive ? (
        <td className='num' data-hub-last='' data-last-ts={pastLastTs}>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>
        </td>
      ) : pastLastTs !== undefined ? (
        <td
          className='num muted'
          data-hub-last=''
          data-last-ts={pastLastTs}
          data-ts={pastLastTs}
          {...util.localizedTitle([{epoch: pastLastTs}])}
        >
          {formatRelativeTime(nowSec, pastLastTs)}
        </td>
      ) : (
        <td className='num muted' data-hub-last=''>—</td>
      );

      ladderSummaryRows.push(
        <tr
          className={slotPastLive ? 'season-detail-row' : 'season-detail-row hide'}
          data-season-for={l.slot}
          data-ladder-id={past.id}
          data-ladder-status={past.status}
        >
          <td className='season-name-cell'>
            <a href={pastHref} className='subtle' title={pastFmtTitle}>
              <strong><tt>{formatSeasonShortName(past)}</tt></strong>
            </a>
          </td>
          {pastLeaderCell}
          <td className='num'>{(pastSummary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
          <td className='num' data-hub-matches=''>
            {(pastSummary?.matchCount ?? 0).toLocaleString('en-US')}
          </td>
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
          <table className='standings-table hub-ladders'>
            <colgroup>
              <col className='col-ladder' />
              <col className='col-leader' />
              <col className='col-entrants' />
              <col className='col-matches' />
              <col className='col-last' />
            </colgroup>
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

  const arenaDescription =
    'Live competitive Pokémon AI battles, rated ladders, Pokémon Showdown bot leaderboards, ' +
    'and tournaments across RBY, ADV, SV, Random Battles, and VGC.';
  return renderer.render({
    id: 'arena',
    title: 'Arena | pkmn.ai',
    description: arenaDescription,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'pkmn.ai Arena',
      url: 'https://pkmn.ai/arena/',
      description: arenaDescription,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon ladder AI',
        'Pokémon battle AI',
      ],
    },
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
    resolveHref: (slug, name, ladderHash, version) =>
      resolveAgentHref(links, slug, name, ladderHash, version),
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
      resolveHref: (slug, name, ladderHash, version) =>
        resolveAgentHref(links, slug, name, ladderHash, version),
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
    resolveHref: (slug, name, ladder, version) =>
      resolveAgentHref(links, slug, name, arena.ladderKey(ladder), version),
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
              hidePickAging:
                matchmakingSnapshot.hasAnyLadderWeight &&
                matchmakingSnapshot.effectiveNormalWeight === 0,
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
          ...(matchmakingSnapshot.hasAnyLadderWeight &&
            matchmakingSnapshot.effectiveNormalWeight === 0
            ? {hidePickAging: true}
            : {}),
          ...(activeLadder
            ? {initialLadderId: activeLadder.id, initialLadderTotal: historyTotal}
            : {}),
        }))}
      </script>
      <script>{util.raw(bundleClient('client-battles'))}</script>
    </>
  );

  const battlesDescription =
    'Watch live competitive Pokémon AI battles between Pokémon Showdown bots, and browse ' +
    'completed ladder and tournament battle replays from the pkmn.ai Arena.';
  return renderer.render({
    id: 'battles',
    title: 'Arena — Battles | pkmn.ai',
    description: battlesDescription,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: 'pkmn.ai Arena — Battles',
      url: 'https://pkmn.ai/arena/battles/',
      description: battlesDescription,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon battle AI',
        'Pokémon battling AI',
      ],
    },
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
    opts: {
      body: string | Buffer;
      contentType: string;
      cacheControl?: string;
      csp?: string;
      etag?: string;
    }
  ) => {
    const body = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
    const etag = opts.etag ?? `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
    const isHtml = opts.contentType.startsWith('text/html');
    const defaultCacheControl = isHtml && build.accountContext.getStore()?.authenticated
      ? 'private, no-cache'
      : 'no-cache';
    res.setHeader('Cache-Control', opts.cacheControl ?? defaultCacheControl);
    if (isHtml) res.setHeader('Vary', 'Cookie');
    res.setHeader('ETag', etag);
    if (opts.contentType.startsWith('image/svg+xml')) {
      res.setHeader(
        'Content-Security-Policy',
        opts.csp ?? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
    } else if (opts.contentType.startsWith('image/')) {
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
      resolveHref: (slug, name, ladder, version) =>
        resolveAgentHref(links, slug, name, ladder ? arena.ladderKey(ladder) : undefined, version),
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
    let fallbackFormat: string;
    if (subdir === 'ladders') {
      const ladder = db.getLadder(rawId);
      if (!arena.isLadderPublic(ladder)) {
        sendHtmlNotFound(res);
        return;
      }
      fallbackFormat = ladder?.format ?? '';
      if (ladder?.team === 'pools') {
        arena.promotePoolsLogs(publicDir, ladder.id);
      }
    } else {
      const tournament = db.getTournament(rawId);
      if (!tournament) {
        sendHtmlNotFound(res);
        return;
      }
      fallbackFormat = tournament.format;
    }
    const logPath = path.join(publicDir, 'arena', subdir, rawId, rawFile);
    if (!fs.existsSync(logPath)) {
      sendHtmlNotFound(res);
      return;
    }
    const rawText = fs.readFileSync(logPath, 'utf8');
    const side = new URL(req.url ?? '/', 'http://localhost').searchParams.get('side');
    if (side === 'both') {
      const parsed = arena.extractBattleLogPayload(rawText);
      const {p1Lines, p2Lines} = arena.extractPerspectiveLogs(parsed.lines);
      const format = parsed.format || fallbackFormat;
      const p1Pokemon = parsed.p1team
        ? teams.buildReplayServerPokemon('p1', parsed.p1team, format)
        : undefined;
      const p2Pokemon = parsed.p2team
        ? teams.buildReplayServerPokemon('p2', parsed.p2team, format)
        : undefined;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(JSON.stringify({
        lines: parsed.lines,
        p1Lines,
        p2Lines,
        ...(p1Pokemon?.length ? {p1Pokemon} : {}),
        ...(p2Pokemon?.length ? {p2Pokemon} : {}),
      }));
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
  app.get('/arena/tournaments/:id/llms.txt', (req, res) => {
    const id = paramStr(req.params.id);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      sendHtmlNotFound(res);
      return;
    }
    const txtPath = path.join(staticDir, 'tours', `${id}.txt`);
    let body: string;
    try {
      body = fs.readFileSync(txtPath, 'utf8');
    } catch {
      sendHtmlNotFound(res);
      return;
    }
    sendWithEtag(req, res, {
      body,
      contentType: 'text/plain; charset=utf-8',
    });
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
      const doc = profile.buildAgentProfileDocument({
        db, agent, links: getLinks(), avatarsDir, nowSeconds: getNowSec(),
      });
      sendWithEtag(req, res, {
        body: `${JSON.stringify(doc, undefined, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      });
      return;
    }

    // Fallback for agent logo assets (`/projects/<slug>.<ext>` and themed SVG variants
    // `/projects/<slug>.(light|dark).svg`) when running without Nginx (local dev / tests);
    // production Nginx serves built files from `public/projects/` directly.
    const themeSvg = /^(.+)\.(light|dark)\.svg$/.exec(rawParam);
    const dot = themeSvg ? -1 : rawParam.lastIndexOf('.');
    if (themeSvg || dot > 0) {
      const logoSlug = themeSvg ? themeSvg[1] : rawParam.slice(0, dot);
      const svgTheme = themeSvg ? (themeSvg[2] as util.SvgColorScheme) : undefined;
      const logoAgent = db.getAgentBySlug(logoSlug);
      if (logoAgent && logoAgent.status !== 'disabled') {
        const logo = profile.resolveAgentLogo(logoAgent, avatarsDir);
        const matches = svgTheme
          ? Boolean(logo?.lightHref && logo.darkHref)
          : logo?.fileName === rawParam;
        if (logo && matches) {
          const query = (req.url ?? '').split('?', 2)[1];
          const v = query ? new URLSearchParams(query).get('v') : undefined;
          const cacheControl = v === logo.hash
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=604800';
          const body = svgTheme
            ? util.applySvgColorScheme(fs.readFileSync(logo.filePath, 'utf8'), svgTheme)
            : fs.readFileSync(logo.filePath);
          sendWithEtag(req, res, {
            body,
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

  const handleProjectBadge = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    slug: string,
    format: 'svg' | 'png'
  ) => {
    const agent = db.getAgentBySlug(slug);
    if (!agent || agent.status === 'disabled') {
      sendHtmlNotFound(res);
      return;
    }
    const url = new URL(req.url ?? '', 'http://localhost');
    const rawLadder = (url.searchParams.get('ladder') ?? '').trim().toLowerCase();
    let ladderSlot: db.LadderSlot | undefined;
    if (rawLadder && !badges.isKnownSlot(rawLadder)) {
      const knownLadder = db.getLadder(rawLadder);
      if (!knownLadder) {
        sendHtmlNotFound(res);
        return;
      }
      ladderSlot = knownLadder.slot;
    }
    const initialOpts = badges.resolveOptions(url.searchParams);
    const data = await badges.buildAgentData({
      db,
      agent,
      theme: initialOpts.theme,
      avatarsDir,
      includeLogo: initialOpts.style === 'card',
    });
    const opts = badges.resolveOptions(url.searchParams, data);
    const svg = badges.renderSvg(data, {...opts, ...(ladderSlot ? {ladderSlot} : {})});
    if (format === 'svg') {
      sendWithEtag(req, res, {
        body: svg,
        contentType: 'image/svg+xml; charset=utf-8',
        cacheControl: badges.CACHE_CONTROL,
        csp: badges.SVG_CSP,
      });
      return;
    }
    const scale: 1 | 2 = url.searchParams.get('scale') === '2' ? 2 : 1;
    const pngEtag =
      `"${crypto.createHash('sha1').update(`png:${scale}:`).update(svg).digest('hex')}"`;
    if (util.matchesIfNoneMatch(req.headers['if-none-match'], pngEtag)) {
      res.setHeader('Cache-Control', badges.CACHE_CONTROL);
      res.setHeader('ETag', pngEtag);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.statusCode = 304;
      res.end();
      return;
    }
    const png = await badges.renderPng(svg, scale);
    sendWithEtag(req, res, {
      body: png,
      contentType: 'image/png',
      cacheControl: badges.CACHE_CONTROL,
      etag: pngEtag,
    });
  };

  app.get('/projects/:slug/badge.svg', (req, res) => {
    handleProjectBadge(req, res, paramStr(req.params.slug), 'svg').catch((err: unknown) => {
      console.error('[badge]', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  });

  app.get('/projects/:slug/badge.png', (req, res) => {
    handleProjectBadge(req, res, paramStr(req.params.slug), 'png').catch((err: unknown) => {
      console.error('[badge]', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  });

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
