import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {AVATARS_DIR, SNAPSHOT_BUCKET_SECONDS} from '../db';
import type * as db from '../db';
import type * as projects from '../static/projects';
import * as aiUi from '../static/ui/ai-panel';
import * as battlesUi from '../static/ui/battles';
import * as fmt from '../static/ui/format';
import * as historyChart from '../static/ui/history-chart';
import * as util from '../static/util';

import type {LiveDocument} from './arena/types';
import * as ratings from './ratings';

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

export const FORMAT_TITLES = fmt.FORMAT_TITLES;
export const liveDisplaySeats = battlesUi.liveDisplaySeats;
export const renderAiWinChartHtml = aiUi.renderAiWinChartHtml;
export const renderAiPanelHtml = aiUi.renderAiPanelHtml;
export const formatShortDay = historyChart.formatShortDay;
export type EloAxis = historyChart.EloAxis;
export const computeEloAxis = historyChart.computeEloAxis;
export type ConfidenceBandPoint = historyChart.ConfidenceBandPoint;
export const renderConfidenceBand = historyChart.renderConfidenceBand;
export const renderSeasonDividers = historyChart.renderSeasonDividers;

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

export interface LogoSize {
  width: number;
  height: number;
}

export interface AgentLinkContext {
  publicDir: string;
  projectMeta: ReadonlyMap<string, ProjectMeta>;
  logoSizes?: ReadonlyMap<string, LogoSize>;
  profileSlugs?: ReadonlySet<string>;
  ladderHash?: string;
}

export function renderLivePanelInner(
  liveDoc: LiveDocument | undefined,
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

const LOGO_CONTENT_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const logoMetaCache = new Map<
  string,
  {mtimeMs: number; size: number; hash: string; themedSvg: boolean}
>();

function getLogoMeta(filePath: string) {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  const hit = logoMetaCache.get(filePath);
  if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const buf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const themedSvg =
    filePath.toLowerCase().endsWith('.svg') && util.hasSvgColorScheme(buf.toString('utf8'));
  const meta = {mtimeMs: st.mtimeMs, size: st.size, hash, themedSvg};
  logoMetaCache.set(filePath, meta);
  return meta;
}

export interface ResolvedAgentLogo {
  filePath: string;
  fileName: string;
  hash: string;
  href: string;
  lightHref?: string;
  darkHref?: string;
  contentType: string;
}

export function resolveAgentLogo(
  agent: Pick<db.AgentRow, 'slug' | 'logo'>,
  avatarsDir = AVATARS_DIR
): ResolvedAgentLogo | undefined {
  if (!agent.logo) return undefined;
  const filePath = path.join(avatarsDir, agent.logo);
  const meta = getLogoMeta(filePath);
  if (!meta) return undefined;
  const ext = (path.extname(agent.logo) || '.png').toLowerCase();
  const fileName = `${agent.slug}${ext}`;
  return {
    filePath,
    fileName,
    hash: meta.hash,
    href: `/projects/${encodeURIComponent(fileName)}?v=${meta.hash}`,
    ...(meta.themedSvg ? {
      lightHref: `/projects/${encodeURIComponent(`${agent.slug}.light.svg`)}?v=${meta.hash}`,
      darkHref: `/projects/${encodeURIComponent(`${agent.slug}.dark.svg`)}?v=${meta.hash}`,
    } : {}),
    contentType: LOGO_CONTENT_TYPES[ext] ?? 'application/octet-stream',
  };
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
  model?: ratings.RatingModel;
}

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
        opts?.loadAllPairs ? opts.loadAllPairs() : pairs,
        opts?.model ? {model: opts.model} : undefined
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

export interface MatchRecordTooltipOptions {
  series?: boolean;
  bestOf?: number;
}

export function formatMatchRecordTooltip(
  counts: MatchRecordCounts,
  opts?: MatchRecordTooltipOptions
): string {
  const total = counts.ww + counts.wt + counts.split + counts.tl + counts.ll;
  const noun = total === 1 ? 'match' : 'matches';
  if (opts?.series) {
    const wins = counts.ww + counts.wt;
    const losses = counts.ll + counts.tl;
    const prefix = opts.bestOf && opts.bestOf > 1 ? `Best-of-${opts.bestOf} ` : '';
    return `${total} ${prefix}${noun} (${wins} W · ${counts.split} T · ${losses} L)`;
  }
  return (
    `${total} ${noun} (` +
    `W: ${counts.ww} WW, ${counts.wt} WT/TW · ` +
    `T: ${counts.split} WL/LW/TT · ` +
    `L: ${counts.ll} LL, ${counts.tl} TL/LT)`
  );
}

export function wtlHeaderTitle(ladder?: Pick<db.LadderRow, 'team' | 'bestOf'>): string {
  if (ladder?.team === 'byot') {
    return ladder.bestOf > 1
      ? `Best-of-${ladder.bestOf} match Wins – Ties – Losses`
      : 'Match Wins – Ties – Losses';
  }
  return WTL_HEADER_TITLE;
}

const DAY_SECONDS = 86_400;
const MAX_CHART_POINTS = 96;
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
