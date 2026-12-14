import * as fs from 'fs';

import sharp from 'sharp';

import {ALL_SLOTS, AVATARS_DIR, isEntryRanked} from '../db';
import type * as db from '../db';
import * as util from '../static/util';

import * as profile from './profile';

export type BadgeStyle = 'card' | 'pill';
export type BadgeTheme = 'light' | 'dark';

export interface BadgeLadderStat {
  ladderId: string;
  slot: db.LadderSlot;
  label: string;
  version: string;
  elo: number;
  ci95: number;
  matches: number;
  ranked: boolean;
  rank?: number;
  isAnchor: boolean;
  status: db.LadderStatus;
}

export interface BadgeLogo {
  uri: string;
  width: number;
  height: number;
}

export interface AgentBadgeData {
  slug: string;
  name: string;
  status: db.AgentRow['status'];
  ladders: BadgeLadderStat[];
  logo?: BadgeLogo;
}

export interface BadgeRenderOptions {
  style?: BadgeStyle;
  ladder?: string;
  ladderSlot?: db.LadderSlot;
  theme?: BadgeTheme;
}

export interface ResolvedBadgeOptions {
  style: BadgeStyle;
  ladder?: string;
  theme: BadgeTheme;
}

export const BADGE_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=60';
export const BADGE_SVG_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

const SLOT_LABELS: Record<db.LadderSlot, string> = {
  rby: 'RBY',
  adv: 'ADV',
  sv: 'SV',
  rand: 'RAND',
  vgc: 'VGC',
};

const LOGO_MAX_H = 22;
const LOGO_MAX_W = 82;

const logoCache = new Map<string, {mtimeMs: number; logo: BadgeLogo}>();

// Unwraps `@media (prefers-color-scheme: dark)` blocks when rasterizing dark-theme SVG logos
// (librsvg does not evaluate prefers-color-scheme) and strips them for light-theme badges.
export function applySvgColorScheme(svgText: string, theme: BadgeTheme): string {
  const re = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svgText)) !== null) {
    out += svgText.slice(last, m.index);
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < svgText.length && depth > 0) {
      if (svgText[i] === '{') depth++;
      else if (svgText[i] === '}') depth--;
      i++;
    }
    if (theme === 'dark') {
      out += svgText.slice(m.index + m[0].length, i - 1);
    }
    last = i;
    re.lastIndex = i;
  }
  out += svgText.slice(last);
  return out;
}

async function loadNormalizedLogo(
  agent: Pick<db.AgentRow, 'slug' | 'logo'>,
  theme: BadgeTheme,
  avatarsDir = AVATARS_DIR
): Promise<BadgeLogo | undefined> {
  const resolved = profile.resolveAgentLogo(agent, avatarsDir);
  if (!resolved) return undefined;
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(resolved.filePath).mtimeMs;
  } catch {
    return undefined;
  }
  const isSvg = resolved.filePath.toLowerCase().endsWith('.svg');
  const cacheKey = isSvg ? `${resolved.filePath}:${theme}` : resolved.filePath;
  const cached = logoCache.get(cacheKey);
  if (cached?.mtimeMs === mtimeMs) return cached.logo;
  try {
    const input: string | Buffer = isSvg
      ? Buffer.from(applySvgColorScheme(fs.readFileSync(resolved.filePath, 'utf8'), theme), 'utf8')
      : resolved.filePath;
    const meta = await sharp(input).metadata();
    const srcW = meta.width || LOGO_MAX_H;
    const srcH = meta.height || LOGO_MAX_H;
    const aspect = srcW / srcH;
    let width = Math.max(10, Math.round(LOGO_MAX_H * aspect));
    let height = LOGO_MAX_H;
    if (width > LOGO_MAX_W) {
      width = LOGO_MAX_W;
      height = Math.max(10, Math.round(width / aspect));
    }
    const png = await sharp(input, isSvg ? {density: 192} : undefined)
      .resize(width * 2, height * 2, {
        fit: 'contain',
        background: {r: 0, g: 0, b: 0, alpha: 0},
      })
      .png({compressionLevel: 9})
      .toBuffer();
    const logo: BadgeLogo = {
      uri: `data:image/png;base64,${png.toString('base64')}`,
      width,
      height,
    };
    logoCache.set(cacheKey, {mtimeMs, logo});
    return logo;
  } catch {
    return undefined;
  }
}

const LADDER_STATUS_PRIORITY: Record<db.LadderStatus, number> = {
  active: 0,
  settling: 1,
  upcoming: 2,
  archived: 3,
};

// Picks one representative active entry per slot (preserving canonical slot order): prefers
// active > settling > upcoming seasons so an unplayed upcoming successor never clobbers a
// settling season or creates duplicate slot tiles, then highest-rated ranked over provisional.
export function selectBestLadderStats(
  active: readonly db.ActiveEntryView[]
): BadgeLadderStat[] {
  const bySlot = new Map<db.LadderSlot, db.ActiveEntryView[]>();
  for (const e of active) {
    const list = bySlot.get(e.slot);
    if (list) list.push(e);
    else bySlot.set(e.slot, [e]);
  }
  const stats: BadgeLadderStat[] = [];
  for (const list of bySlot.values()) {
    list.sort(
      (a, b) =>
        LADDER_STATUS_PRIORITY[a.ladderStatus] - LADDER_STATUS_PRIORITY[b.ladderStatus] ||
        (isEntryRanked(a) ? 0 : 1) - (isEntryRanked(b) ? 0 : 1) ||
        b.elo - a.elo ||
        a.se - b.se ||
        b.versionId - a.versionId
    );
    const e = list[0];
    const ranked = isEntryRanked(e);
    stats.push({
      ladderId: e.ladderId,
      slot: e.slot,
      label: SLOT_LABELS[e.slot] ?? e.slot.toUpperCase(),
      version: e.version,
      elo: Math.round(e.elo),
      ci95: Math.round(1.96 * e.se),
      matches: e.matches,
      ranked,
      rank: ranked && !e.isAnchor ? e.rankCurrent : undefined,
      isAnchor: e.isAnchor,
      status: e.ladderStatus,
    });
  }
  return stats;
}

export async function buildAgentBadgeData(opts: {
  db: db.Database;
  agent: db.AgentRow;
  theme?: BadgeTheme;
  avatarsDir?: string;
  includeLogo?: boolean;
}): Promise<AgentBadgeData> {
  const {db, agent, theme = 'light', avatarsDir = AVATARS_DIR, includeLogo = true} = opts;
  const ladders = selectBestLadderStats(db.getActiveEntriesForAgent(agent.id));
  const logo = includeLogo ? await loadNormalizedLogo(agent, theme, avatarsDir) : undefined;

  return {
    slug: agent.slug,
    name: agent.name,
    status: agent.status,
    ladders,
    ...(logo ? {logo} : {}),
  };
}

export function resolveBadgeOptions(
  query: URLSearchParams,
  data?: AgentBadgeData
): ResolvedBadgeOptions {
  const rawTheme = (query.get('theme') ?? '').trim().toLowerCase();
  const theme: BadgeTheme = rawTheme === 'dark' ? 'dark' : 'light';

  const rawLadder = (query.get('ladder') ?? '').trim().toLowerCase();
  const ladder = rawLadder || undefined;

  const rawStyle = (query.get('style') ?? '').trim().toLowerCase();
  const style: BadgeStyle = rawStyle === 'pill'
    ? 'pill'
    : rawStyle === 'card'
      ? 'card'
      : ladder !== undefined
        ? 'pill'
        : 'card';

  if (style === 'pill' && !ladder && data && data.ladders.length > 0) {
    return {style, ladder: data.ladders[0].slot, theme};
  }
  return {style, ...(ladder ? {ladder} : {}), theme};
}

interface Palette {
  bg: string;
  tileBg: string;
  headerBg: string;
  border: string;
  divider: string;
  fg: string;
  muted: string;
  rank1: string;
  rankTop: string;
  pillLeftBg: string;
  pillLeftFg: string;
}

const PALETTES: Record<BadgeTheme, Palette> = {
  light: {
    bg: '#ffffff',
    tileBg: '#f6f8fa',
    headerBg: '#f6f8fa',
    border: '#d0d7de',
    divider: '#e5e9ee',
    fg: '#1f2328',
    muted: '#656d76',
    rank1: '#1a7f37',
    rankTop: '#0969da',
    pillLeftBg: '#24292f',
    pillLeftFg: '#ffffff',
  },
  dark: {
    bg: '#161b22',
    tileBg: '#21262d',
    headerBg: '#0d1117',
    border: '#30363d',
    divider: '#262c36',
    fg: '#e6edf3',
    muted: '#8b949e',
    rank1: '#3fb950',
    rankTop: '#58a6ff',
    pillLeftBg: '#21262d',
    pillLeftFg: '#e6edf3',
  },
};

const SANS_FONT = 'DejaVu Sans, Verdana, Geneva, sans-serif';
const MONO_FONT = 'DejaVu Sans Mono, Menlo, Consolas, monospace';

function estimateTextWidth(text: string, fontSize: number, bold = false, mono = false): number {
  if (mono) return Math.ceil(text.length * fontSize * 0.63);
  let units = 0;
  for (const ch of text) {
    if (' ilI1|.,:;\'!'.includes(ch)) units += 0.36;
    else if ('fjrt()-'.includes(ch)) units += 0.44;
    else if ('MW@#%&'.includes(ch)) units += 0.88;
    else if (ch >= 'A' && ch <= 'Z') units += 0.70;
    else units += 0.58;
  }
  return Math.ceil(units * fontSize * (bold ? 1.07 : 1.0));
}

function truncateText(text: string, maxPx: number, fontSize: number, bold = false): string {
  if (estimateTextWidth(text, fontSize, bold) <= maxPx) return text;
  let cut = text.length;
  while (cut > 1 && estimateTextWidth(`${text.slice(0, cut)}…`, fontSize, bold) > maxPx) {
    cut--;
  }
  return `${text.slice(0, Math.max(1, cut))}…`;
}

function rankColor(stat: BadgeLadderStat, pal: Palette): string {
  if (stat.isAnchor) return pal.muted;
  if (stat.rank === 1) return pal.rank1;
  if (stat.rank !== undefined && stat.rank <= 3) return pal.rankTop;
  if (stat.rank !== undefined) return pal.fg;
  return pal.muted;
}

function formatRankShort(stat: BadgeLadderStat): string {
  if (stat.isAnchor) return 'Anchor';
  if (stat.rank !== undefined) return `#${stat.rank}`;
  if (stat.matches > 0) return 'Prov.';
  return 'New';
}

export function isKnownSlot(value: string): value is db.LadderSlot {
  return (ALL_SLOTS as readonly string[]).includes(value);
}

function findLadderStat(
  data: Pick<AgentBadgeData, 'ladders'>,
  query?: string,
  fallbackSlot?: db.LadderSlot
): {
  label: string;
  stat?: BadgeLadderStat;
} {
  if (!query) {
    const first = data.ladders[0];
    return {label: first ? first.label : 'Arena', stat: first};
  }
  const low = query.toLowerCase();
  const matched = data.ladders.find(
    l => l.slot === low || l.ladderId.toLowerCase() === low
  );
  if (matched) return {label: matched.label, stat: matched};
  const slotMatch = ALL_SLOTS.find(s => s === low) ?? fallbackSlot;
  return {label: slotMatch ? SLOT_LABELS[slotMatch] : 'Arena'};
}

function computePillLayout(
  data: Pick<AgentBadgeData, 'name' | 'ladders'>,
  ladderQuery?: string,
  fallbackSlot?: db.LadderSlot
) {
  const {label, stat} = findLadderStat(data, ladderQuery, fallbackSlot);
  const leftText = `pkmn.ai · ${label}`;
  const h = 22;
  const fontSize = 11;
  const padX = 8;

  let rightLead: string;
  let rightRest = '';

  if (!stat) {
    rightLead = 'Unranked';
  } else if (stat.isAnchor) {
    rightLead = 'Anchor';
    rightRest = stat.matches > 0 ? ` · ${stat.elo} ±${stat.ci95}` : '';
  } else if (stat.rank !== undefined) {
    rightLead = `#${stat.rank}`;
    rightRest = ` · ${stat.elo} ±${stat.ci95}`;
  } else if (stat.matches > 0) {
    rightLead = 'Provisional';
    rightRest = ` · ${stat.elo} ±${stat.ci95}`;
  } else {
    rightLead = 'Unranked';
  }

  const leftW = estimateTextWidth(leftText, fontSize, true) + padX * 2 + 4;
  const leadW = estimateTextWidth(rightLead, fontSize, true);
  const restW = rightRest ? estimateTextWidth(rightRest, fontSize, false, true) : 0;
  const rightW = leadW + restW + padX * 2 + 6;
  const totalW = leftW + rightW;
  return {stat, leftText, h, fontSize, padX, rightLead, rightRest, leftW, rightW, totalW};
}

export function computePillBadgeWidth(
  data: Pick<AgentBadgeData, 'name' | 'ladders'>,
  ladderQuery?: string
): number {
  return computePillLayout(data, ladderQuery).totalW;
}

function renderPillBadgeSvg(
  data: AgentBadgeData,
  pal: Palette,
  theme: BadgeTheme,
  ladderQuery?: string,
  fallbackSlot?: db.LadderSlot
): string {
  const {
    stat, leftText, h, fontSize, padX, rightLead, rightRest, leftW, rightW, totalW,
  } = computePillLayout(data, ladderQuery, fallbackSlot);
  const rightLeadColor = stat && !stat.isAnchor && stat.rank !== undefined
    ? rankColor(stat, pal)
    : pal.muted;
  const aria = `${data.name} ${leftText}: ${rightLead}${rightRest}`;

  const rightContent = rightRest
    ? `<text x="${leftW + padX}" y="15" font-family="${SANS_FONT}" font-size="${fontSize}">` +
        `<tspan font-weight="700" fill="${rightLeadColor}">${util.escapeHtml(rightLead)}</tspan>` +
        `<tspan dx="4" font-family="${MONO_FONT}" fill="${pal.fg}">` +
          `${util.escapeHtml(rightRest.trimStart())}</tspan>` +
      '</text>'
    : `<text x="${leftW + padX}" y="15" font-family="${SANS_FONT}" font-size="${fontSize}" ` +
        `font-weight="700" fill="${rightLeadColor}">${util.escapeHtml(rightLead)}</text>`;

  const bgSvg = theme === 'dark'
    ? '<defs>' +
        `<clipPath id="bclip"><rect width="${totalW}" height="${h}" rx="4" ry="4"/></clipPath>` +
      '</defs>' +
      '<g clip-path="url(#bclip)">' +
        `<rect width="${leftW}" height="${h}" fill="${pal.pillLeftBg}"/>` +
        `<rect x="${leftW}" width="${rightW}" height="${h}" fill="${pal.bg}"/>` +
      '</g>' +
      `<rect x="0.5" y="0.5" width="${totalW - 1}" height="${h - 1}" rx="3.5" ry="3.5" ` +
        `fill="none" stroke="${pal.border}"/>`
    : `<path d="M${leftW},0.5 H${totalW - 4} A3.5,3.5 0 0 1 ${totalW - 0.5},4 ` +
        `V${h - 4} A3.5,3.5 0 0 1 ${totalW - 4},${h - 0.5} H${leftW} Z" ` +
        `fill="${pal.bg}" stroke="${pal.border}"/>` +
      `<path d="M4,0 H${leftW} V${h} H4 A4,4 0 0 1 0,${h - 4} V4 A4,4 0 0 1 4,0 Z" ` +
        `fill="${pal.pillLeftBg}"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${h}" ` +
    `viewBox="0 0 ${totalW} ${h}" role="img" aria-label="${util.escapeHtml(aria)}">` +
    `<title>${util.escapeHtml(aria)}</title>` +
    bgSvg +
    `<text x="${padX}" y="15" font-family="${SANS_FONT}" font-size="${fontSize}" ` +
      `font-weight="700" fill="${pal.pillLeftFg}">${util.escapeHtml(leftText)}</text>` +
    rightContent +
    '</svg>';
}

const CARD_EMPTY_MSG = 'Registered on pkmn.ai · No active ladders yet';

function computeCardLayout(data: Pick<AgentBadgeData, 'name' | 'ladders' | 'logo'>) {
  const maxW = 480;
  const headerH = 38;
  const padX = 12;
  const padY = 8;
  const tileH = 26;
  const baseTileW = 147;
  const gapX = 8;
  const gapY = 6;
  const brandW = 54;

  const ladders = data.ladders.slice(0, 6);
  const cols = ladders.length === 0 ? 0 : Math.min(3, ladders.length);
  const rows = ladders.length === 0 ? 0 : Math.ceil(ladders.length / 3);
  const h = rows === 0
    ? headerH + 34
    : headerH + padY * 2 + rows * tileH + (rows - 1) * gapY;

  const logoSpan = data.logo ? data.logo.width + 8 : 0;
  const nameW = estimateTextWidth(data.name, 13, true);
  const headerNeededW = padX * 2 + logoSpan + nameW + 18 + brandW;
  const bodyNeededW = cols === 0
    ? padX * 2 + estimateTextWidth(CARD_EMPTY_MSG, 11) + 8
    : padX * 2 + cols * baseTileW + (cols - 1) * gapX;
  const w = Math.min(maxW, Math.max(bodyNeededW, headerNeededW));

  const innerW = w - padX * 2;
  const tileW = cols > 0 ? Math.floor((innerW - gapX * (cols - 1)) / cols) : 0;
  return {w, h, headerH, padX, padY, tileH, gapX, gapY, brandW, ladders, cols, tileW, logoSpan};
}

export function computeCardBadgeWidth(
  data: Pick<AgentBadgeData, 'name' | 'ladders' | 'logo'>
): number {
  return computeCardLayout(data).w;
}

function renderCardBadgeSvg(data: AgentBadgeData, pal: Palette): string {
  const {
    w, h, headerH, padX, padY, tileH, gapX, gapY, brandW, ladders, tileW, logoSpan,
  } = computeCardLayout(data);

  const logoNode = data.logo
    ? `<image x="${padX}" y="${Math.round((headerH - data.logo.height) / 2)}" ` +
        `width="${data.logo.width}" height="${data.logo.height}" href="${data.logo.uri}" ` +
        'preserveAspectRatio="xMidYMid meet"/>'
    : '';

  const nameX = padX + logoSpan;
  const maxNameW = Math.max(80, w - nameX - padX - brandW - 8);
  const displayName = truncateText(data.name, maxNameW, 13, true);

  let bodySvg: string;
  if (ladders.length === 0) {
    bodySvg = `<text x="${padX}" y="${headerH + 21}" font-family="${SANS_FONT}" font-size="11" ` +
      `fill="${pal.muted}">${util.escapeHtml(CARD_EMPTY_MSG)}</text>`;
  } else {
    bodySvg = ladders.map((l, idx) => {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      const tx = padX + col * (tileW + gapX);
      const ty = headerH + padY + row * (tileH + gapY);
      const rankTxt = formatRankShort(l);
      const rColor = rankColor(l, pal);
      const ratingNode = l.matches > 0
        ? `<text x="${tx + tileW - 7}" y="${ty + 17}" text-anchor="end" ` +
            `font-family="${MONO_FONT}" font-size="10">` +
            `<tspan font-weight="700" fill="${pal.fg}">${l.elo}</tspan>` +
            `<tspan dx="2" fill="${pal.muted}">±${l.ci95}</tspan>` +
          '</text>'
        : `<text x="${tx + tileW - 7}" y="${ty + 17}" text-anchor="end" ` +
            `font-family="${MONO_FONT}" font-size="10" fill="${pal.muted}">—</text>`;
      return `<rect x="${tx}" y="${ty}" width="${tileW}" height="${tileH}" rx="4" ry="4" ` +
          `fill="${pal.tileBg}" stroke="${pal.border}"/>` +
        `<text x="${tx + 7}" y="${ty + 17}" font-family="${SANS_FONT}" font-size="10">` +
          `<tspan font-weight="700" fill="${pal.fg}">${util.escapeHtml(l.label)}</tspan>` +
          `<tspan dx="4" font-size="9.5" font-weight="700" fill="${rColor}">` +
            `${util.escapeHtml(rankTxt)}</tspan>` +
        '</text>' +
        ratingNode;
    }).join('');
  }

  const summaryParts = ladders.map(
    l => `${l.label} ${formatRankShort(l)}${l.matches > 0 ? ` ${l.elo}±${l.ci95}` : ''}`
  );
  const aria = `${data.name} on pkmn.ai` +
    (summaryParts.length > 0 ? `: ${summaryParts.join(', ')}` : '');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" ` +
    `viewBox="0 0 ${w} ${h}" role="img" aria-label="${util.escapeHtml(aria)}">` +
    `<title>${util.escapeHtml(aria)}</title>` +
    `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="6" ry="6" ` +
      `fill="${pal.bg}" stroke="${pal.border}"/>` +
    logoNode +
    `<text x="${nameX}" y="24" font-family="${SANS_FONT}" font-size="13" font-weight="700" ` +
      `fill="${pal.fg}">${util.escapeHtml(displayName)}</text>` +
    `<text x="${w - padX}" y="23" text-anchor="end" font-family="${MONO_FONT}" font-size="10.5" ` +
      `font-weight="700" fill="${pal.muted}">pkmn.ai</text>` +
    `<line x1="1" y1="${headerH}" x2="${w - 1}" y2="${headerH}" stroke="${pal.divider}"/>` +
    bodySvg +
    '</svg>';
}

export function renderBadgeSvg(
  data: AgentBadgeData,
  opts: BadgeRenderOptions = {}
): string {
  const theme: BadgeTheme = opts.theme === 'dark' ? 'dark' : 'light';
  const pal = PALETTES[theme];
  const style: BadgeStyle = opts.style ?? (opts.ladder ? 'pill' : 'card');
  if (style === 'pill') return renderPillBadgeSvg(data, pal, theme, opts.ladder, opts.ladderSlot);
  return renderCardBadgeSvg(data, pal);
}

export async function renderBadgePng(svg: string, scale: 1 | 2 = 1): Promise<Buffer> {
  const density = scale === 2 ? 144 : 72;
  return sharp(Buffer.from(svg, 'utf8'), {density})
    .png({compressionLevel: 9})
    .toBuffer();
}
