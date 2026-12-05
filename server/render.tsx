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
import * as util from '../static/util';
import {getDex, hashTeam} from '../teams';

import * as arena from './arena';
import * as matchmaking from './matchmaking';
import * as profile from './profile';
import * as ratings from './ratings';
import * as stats from './stats';
import {parsePoolTeamLabel} from './teams';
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

export const FORMAT_TITLES: Record<string, string> = {
  gen1ou: '[Gen 1] OU',
  gen3ou: '[Gen 3] OU',
  gen9ou: '[Gen 9] OU',
  gen9randombattle: '[Gen 9] Random Battle',
  gen9championsvgc2026regmc: '[Gen 9 Champions] VGC 2026 Reg M-C',
  gen9championsvgc2026regmd: '[Gen 9 Champions] VGC 2026 Reg M-D',
  gen9championsvgc2026regmdbo3: '[Gen 9 Champions] VGC 2026 Reg M-D (Bo3)',
};

const LADDER_SCRIPT = `
  (function() {
    ${util.UPDATE_TABLE_PAGER_SCRIPT}
    const VER_KEY = 'pkmn-ladder-versions';
    const VALID_MODES = {active: true, best: true, all: true};
    const verRadios = Array.from(document.querySelectorAll('input[name="versions"]'));
    const verNav = verRadios[0] ? verRadios[0].closest('nav') : null;
    const hasVerFilter = Boolean(verNav && !verNav.classList.contains('hide'));
    const rows = Array.from(document.querySelectorAll('#standings .standings-table tbody tr'));
    const pager = document.getElementById('standings-pager');
    const prevBtn = document.getElementById('standings-pager-prev');
    const nextBtn = document.getElementById('standings-pager-next');
    const pageSize = (pager && Number(pager.dataset.pageSize)) || ${util.TABLE_PAGE_SIZE};
    const statsRoot = document.getElementById('ladder-stats');
    const historySec = document.getElementById('history');
    const matchupsSec = document.getElementById('matchups');
    const readSavedMode = () => {
      try {
        const saved = localStorage.getItem(VER_KEY);
        return saved && Object.prototype.hasOwnProperty.call(VALID_MODES, saved) ? saved : null;
      } catch {
        return null;
      }
    };
    const checked = verRadios.find(r => r.checked);
    let mode = checked ? checked.value : 'active';
    let page = 1;

    const syncRadios = () => {
      verRadios.forEach(r => { r.checked = r.value === mode; });
    };

    const matchesMode = row => {
      if (mode === 'all') return true;
      if (mode === 'best') return Boolean(row.dataset.best);
      return Boolean(row.dataset.active);
    };

    const syncVerSection = sec => {
      if (!sec) return;
      let activeEmpty = true;
      sec.querySelectorAll('.ver-pane').forEach(pane => {
        const show = pane.dataset.mode === mode;
        pane.classList.toggle('hide', !show);
        if (show) activeEmpty = pane.dataset.empty === 'true';
      });
      sec.classList.toggle('hide', activeEmpty);
    };

    const applyStandings = () => {
      const matching = rows.filter(matchesMode);
      const state = updateTablePager(pager, page, matching.length, pageSize);
      page = state.page;
      const start = (page - 1) * pageSize;
      const visible = new Set(matching.slice(start, start + pageSize));
      rows.forEach(row => {
        row.classList.toggle('hide', !visible.has(row));
      });
    };

    const applyStats = () => {
      if (!statsRoot) return;
      statsRoot.querySelectorAll('table.stats-table tbody').forEach(tbody => {
        let visibleCount = 0;
        const emptyRow = tbody.querySelector('tr.stats-empty-row');
        Array.from(tbody.children).forEach(tr => {
          if (
            tr.classList.contains('battle-detail-row') ||
            tr.classList.contains('stats-empty-row')
          ) {
            return;
          }
          const show = matchesMode(tr);
          tr.classList.toggle('hide', !show);
          if (show) {
            visibleCount++;
          } else {
            const poolId = tr.getAttribute('data-pool-id');
            if (poolId) {
              const detail = tbody.querySelector('tr[data-pool-detail="' + poolId + '"]');
              if (detail) detail.classList.add('hide');
              tr.setAttribute('aria-expanded', 'false');
              const arrow = tr.querySelector('.battle-toggle');
              if (arrow) arrow.textContent = '\\u25b8';
            }
          }
        });
        if (emptyRow) emptyRow.classList.toggle('hide', visibleCount > 0);
      });
    };

    const applyMode = () => {
      applyStandings();
      applyStats();
      syncVerSection(historySec);
      syncVerSection(matchupsSec);
    };

    if (hasVerFilter) {
      const saved = readSavedMode();
      if (saved) {
        mode = saved;
        syncRadios();
      }
      const syncFromStorage = () => {
        const next = readSavedMode() || 'active';
        if (next === mode) return;
        mode = next;
        page = 1;
        syncRadios();
        applyMode();
      };
      window.addEventListener('storage', ev => {
        if (ev.key !== VER_KEY && ev.key !== null) return;
        syncFromStorage();
      });
      window.addEventListener('pageshow', ev => {
        if (ev.persisted) syncFromStorage();
      });
    }

    if (mode !== 'active') applyMode();

    verRadios.forEach(r => r.addEventListener('change', () => {
      mode = r.value;
      page = 1;
      try { localStorage.setItem(VER_KEY, mode); } catch {}
      applyMode();
    }));

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (page > 1) {
          page--;
          applyStandings();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        page++;
        applyStandings();
      });
    }

    const seasonSelect = document.getElementById('season-select');
    if (seasonSelect) {
      seasonSelect.addEventListener('change', () => {
        if (seasonSelect.value) {
          window.location.href = seasonSelect.value;
        }
      });
    }
  })();
`;

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatWinPct(win: number, integer?: boolean): string {
  return integer ? `${Math.round(win * 100)}%` : `${(win * 100).toFixed(1)}%`;
}

export function renderAiStatsHtml(
  slot: 'p1' | 'p2',
  info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): string {
  if (!info) return '<span class="ai-silent">no /info telemetry</span>';
  const parts: string[] = [];
  if (info.win !== undefined) {
    parts.push(
      `<span>Win <span class="ai-win-${slot}">${formatWinPct(info.win, opts?.integerWinPct)}` +
      '</span></span>'
    );
  }
  if (info.depth !== undefined) {
    const depthText = info.seldepth !== undefined
      ? `${info.depth}/${info.seldepth}`
      : `${info.depth}`;
    parts.push(`<span>Depth <span class="ai-stat-val">${depthText}</span></span>`);
  } else if (info.seldepth !== undefined) {
    parts.push(`<span>Seldepth <span class="ai-stat-val">${info.seldepth}</span></span>`);
  }
  if (info.nodes !== undefined) {
    const count = formatCompactCount(info.nodes);
    parts.push(`<span>Nodes <span class="ai-stat-val">${count}</span></span>`);
  }
  if (info.nps !== undefined) {
    parts.push(`<span>NPS <span class="ai-stat-val">${formatCompactCount(info.nps)}</span></span>`);
  }
  if (parts.length === 0) return '<span class="ai-silent">no /info telemetry</span>';
  return parts.join('<span class="muted">·</span>');
}

export function renderAiWinBarHtml(
  p1Name: string,
  p2Name: string,
  p1Info: arena.PublicAgentInfo | undefined,
  p2Info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): string {
  const p1WinRaw = p1Info?.win;
  const p2WinRaw = p2Info?.win;
  if (p1WinRaw === undefined && p2WinRaw === undefined) return '';
  const integer = opts?.integerWinPct;
  const p1Win = p1WinRaw ?? (1 - p2WinRaw!);
  const p2ViewOfP1 = p2WinRaw !== undefined ? 1 - p2WinRaw : undefined;
  const fillPct = Math.max(3, Math.min(97, p1Win * 100));
  const p1Clean = cleanAiSlotName(p1Name, 'P1');
  const p2Clean = cleanAiSlotName(p2Name, 'P2');
  const p1BarLabel = p1Clean ? `${p1Clean} (P1)` : 'P1';
  const p2BarLabel = p2Clean ? `${p2Clean} (P2)` : 'P2';
  const p1MarkLabel = p1Clean || 'P1';
  const p2MarkLabel = p2Clean || 'P2';
  const tipParts: string[] = [];
  if (p1WinRaw !== undefined) tipParts.push(`${p1BarLabel}: ${formatWinPct(p1WinRaw, integer)}`);
  if (p2WinRaw !== undefined) tipParts.push(`${p2BarLabel}: ${formatWinPct(p2WinRaw, integer)}`);
  const markHtml = p1WinRaw !== undefined && p2ViewOfP1 !== undefined
    ? `<div class="ai-winbar-mark" style="left:calc(${(p2ViewOfP1 * 100).toFixed(1)}% - 1.5px)" ` +
      `title="${util.escapeHtml(p2MarkLabel)} estimate of ${util.escapeHtml(p1MarkLabel)} win%: ` +
      `${formatWinPct(p2ViewOfP1, integer)}"></div>`
    : '';
  return `<div class="ai-winbar-track" title="${util.escapeHtml(tipParts.join(' · '))}">` +
    `<div class="ai-winbar-fill" style="width:${fillPct.toFixed(1)}%"></div>` +
    '<div class="ai-winbar-mid" title="50%"></div>' +
    markHtml +
  '</div>';
}

export type AiChartMetric = 'win' | 'depth' | 'nodes' | 'nps';

export interface AiWinChartOptions {
  activeTurn?: number;
  interactive?: boolean;
  integerWinPct?: boolean;
  compact?: boolean;
  title?: string;
  metric?: AiChartMetric;
  p1Name?: string;
  p2Name?: string;
}

export function swapWinHistory(
  points: readonly arena.WinHistoryPoint[] | undefined
): arena.WinHistoryPoint[] | undefined {
  if (!points || points.length === 0) return undefined;
  return points.map(pt => ({
    turn: pt.turn,
    ...(pt.p2 !== undefined ? {p1: pt.p2} : {}),
    ...(pt.p1 !== undefined ? {p2: pt.p1} : {}),
    ...(pt.p2Depth !== undefined ? {p1Depth: pt.p2Depth} : {}),
    ...(pt.p1Depth !== undefined ? {p2Depth: pt.p1Depth} : {}),
    ...(pt.p2Nodes !== undefined ? {p1Nodes: pt.p2Nodes} : {}),
    ...(pt.p1Nodes !== undefined ? {p2Nodes: pt.p1Nodes} : {}),
    ...(pt.p2Nps !== undefined ? {p1Nps: pt.p2Nps} : {}),
    ...(pt.p1Nps !== undefined ? {p2Nps: pt.p1Nps} : {}),
  }));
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

export function renderSideLabelNode(side: SideDisplayLabel, bold: boolean): util.Child {
  const nameNode = bold ? <strong>{side.name}</strong> : side.name;
  return side.version
    ? <>{nameNode} <code className='muted'>{side.version}</code></>
    : nameNode;
}

function cleanAiSlotName(name: string | undefined, slot: 'P1' | 'P2'): string {
  if (!name || name === 'P1' || name === 'P2') return '';
  const suffix = ` (${slot})`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

function formatAiStripHead(
  name: string | undefined,
  version: string | undefined,
  slot: 'P1' | 'P2'
): string {
  const clean = cleanAiSlotName(name, slot);
  if (!clean) return `<span class="ai-slot-tag">${slot}</span>`;
  const verHtml = version ? ` <code class="muted">${util.escapeHtml(version)}</code>` : '';
  return `<span class="ai-slot-head"><span class="ai-slot-tag">${slot}</span> ` +
    `<span class="ai-slot-name">${util.escapeHtml(clean)}</span>${verHtml}</span>`;
}

interface AiMetricSpec {
  id: AiChartMetric;
  tabLabel: string;
  heading: string;
  ariaLabel: string;
  p1Legend: string;
  p2Legend: string;
  isWin: boolean;
  pickP1: (pt: arena.WinHistoryPoint) => number | undefined;
  pickP2: (pt: arena.WinHistoryPoint) => number | undefined;
  formatTick: (val: number) => string;
  formatTip: (val: number, integer?: boolean) => string;
}

function formatCompactTick(val: number): string {
  return formatCompactCount(val).replace(/\.0+(?=[kM]$)/, '');
}

const AI_CHART_METRICS: readonly AiMetricSpec[] = [
  {
    id: 'win',
    tabLabel: 'Win %',
    heading: 'Win probability',
    ariaLabel: 'Win probability by turn',
    p1Legend: 'P1 win%',
    p2Legend: '1−P2 win%',
    isWin: true,
    pickP1: pt => pt.p1,
    pickP2: pt => pt.p2,
    formatTick: val => String(Math.round(val * 100)),
    formatTip: (val, integer) => formatWinPct(val, integer),
  },
  {
    id: 'depth',
    tabLabel: 'Depth',
    heading: 'Search depth',
    ariaLabel: 'Search depth by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Depth,
    pickP2: pt => pt.p2Depth,
    formatTick: val => String(Math.round(val)),
    formatTip: val => String(Math.round(val)),
  },
  {
    id: 'nodes',
    tabLabel: 'Nodes',
    heading: 'Search nodes',
    ariaLabel: 'Search nodes by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Nodes,
    pickP2: pt => pt.p2Nodes,
    formatTick: val => formatCompactTick(val),
    formatTip: val => formatCompactCount(val),
  },
  {
    id: 'nps',
    tabLabel: 'NPS',
    heading: 'Nodes / sec',
    ariaLabel: 'Nodes per second by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Nps,
    pickP2: pt => pt.p2Nps,
    formatTick: val => formatCompactTick(val),
    formatTip: val => formatCompactCount(val),
  },
];

function niceAxisMax(maxVal: number, isDepth: boolean): number {
  if (maxVal <= 0) return isDepth ? 2 : 10;
  if (isDepth) return Math.max(2, Math.ceil(maxVal / 2) * 2);
  if (maxVal < 2) return 2;
  const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const norm = maxVal / exp;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * exp;
}

function renderAiMetricViewHtml(
  spec: AiMetricSpec,
  points: readonly arena.WinHistoryPoint[],
  opts: AiWinChartOptions | undefined,
  hidden: boolean
): string {
  const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
  const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
  if (!hasP1 && !hasP2) return '';

  const W = opts?.compact ? 360 : 560;
  const H = 84;
  const padL = spec.isWin ? 28 : 36;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xFor = (i: number) =>
    padL + (points.length <= 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);

  let yMax = 1;
  if (!spec.isWin) {
    let rawMax = 0;
    for (const pt of points) {
      const a = spec.pickP1(pt);
      const b = spec.pickP2(pt);
      if (a !== undefined && a > rawMax) rawMax = a;
      if (b !== undefined && b > rawMax) rawMax = b;
    }
    yMax = niceAxisMax(rawMax, spec.id === 'depth');
  }
  const yFor = (val: number) =>
    padT + (1 - Math.max(0, Math.min(1, val / yMax))) * plotH;

  const buildPath = (pick: (pt: arena.WinHistoryPoint) => number | undefined): string => {
    let d = '';
    let open = false;
    for (let i = 0; i < points.length; i++) {
      const val = pick(points[i]);
      if (val === undefined) {
        open = false;
        continue;
      }
      d += `${open ? 'L' : 'M'}${xFor(i).toFixed(1)},${yFor(val).toFixed(1)}`;
      open = true;
    }
    return d;
  };

  const p1Path = hasP1 ? buildPath(spec.pickP1) : '';
  const p2Path = hasP2
    ? buildPath(pt => {
      const v = spec.pickP2(pt);
      if (v === undefined) return undefined;
      return spec.isWin ? 1 - v : v;
    })
    : '';

  let activeIdx = points.length - 1;
  if (opts?.activeTurn !== undefined) {
    activeIdx = 0;
    for (let i = 0; i < points.length; i++) {
      if (points[i].turn <= opts.activeTurn) activeIdx = i;
    }
  }
  const curPt = points[activeIdx];
  const curX = xFor(activeIdx);
  const curP1 = spec.pickP1(curPt);
  const curP2Raw = spec.pickP2(curPt);
  const curP2Plot = curP2Raw !== undefined ? (spec.isWin ? 1 - curP2Raw : curP2Raw) : undefined;

  const interactive = Boolean(opts?.interactive);
  const edge = (k: number) =>
    k <= 0
      ? padL
      : k >= points.length
        ? W - padR
        : Number(((xFor(k - 1) + xFor(k)) / 2).toFixed(1));

  let hits = '';
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const cx = xFor(i);
    const x0 = edge(i);
    const x1 = edge(i + 1);
    const rw = Math.max(0.1, x1 - x0);
    const tipParts = [`Turn ${pt.turn}`];
    let dataAttrs = ` data-turn="${pt.turn}" data-x="${cx.toFixed(1)}"`;
    const v1 = spec.pickP1(pt);
    const v2 = spec.pickP2(pt);
    if (v1 !== undefined) {
      const p1Text = spec.formatTip(v1, opts?.integerWinPct);
      tipParts.push(`P1 ${p1Text}`);
      dataAttrs += ` data-p1="${p1Text}" data-p1-y="${yFor(v1).toFixed(1)}"`;
    }
    if (v2 !== undefined) {
      const p2Text = spec.formatTip(v2, opts?.integerWinPct);
      const v2Plot = spec.isWin ? 1 - v2 : v2;
      tipParts.push(`P2 ${p2Text}`);
      dataAttrs += ` data-p2="${p2Text}" data-p2-y="${yFor(v2Plot).toFixed(1)}"`;
    }
    if (interactive) dataAttrs += ` data-seek-turn="${pt.turn}"`;
    hits += `<rect class="ai-chart-hit"${dataAttrs} x="${x0.toFixed(1)}" y="${padT - 4}" ` +
      `width="${rw.toFixed(1)}" height="${plotH + 8}" fill="transparent" ` +
      `aria-label="${util.escapeHtml(tipParts.join(' · '))}" />`;
  }

  const firstLabel = `T${points[0].turn}`;
  const lastLabel = `T${points[points.length - 1].turn}`;
  const curLabel = `T${curPt.turn}`;
  const showCurLabel = points.length > 2 && activeIdx > 0 && activeIdx < points.length - 1;

  return `<div class="ai-chart-view${hidden ? ' hide' : ''}" data-metric="${spec.id}">` +
    '<div class="ai-chart-plot">' +
      `<svg class="ai-chart-svg" viewBox="0 0 ${W} ${H}" data-pad-l="${padL}" role="img" ` +
        `aria-label="${spec.ariaLabel}">` +
        `<line x1="${padL}" y1="${yFor(yMax)}" x2="${W - padR}" y2="${yFor(yMax)}" ` +
          'stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />' +
        `<line x1="${padL}" y1="${yFor(yMax / 2)}" x2="${W - padR}" y2="${yFor(yMax / 2)}" ` +
          'stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="3 3" stroke-width="1" />' +
        `<line x1="${padL}" y1="${yFor(0)}" x2="${W - padR}" y2="${yFor(0)}" ` +
          'stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />' +
        `<text x="${padL - 4}" y="${yFor(yMax) + 3}" text-anchor="end" fill="currentColor" ` +
          'fill-opacity="0.55" font-size="9" font-family="monospace">' +
          `${spec.formatTick(yMax)}</text>` +
        `<text x="${padL - 4}" y="${yFor(yMax / 2) + 3}" text-anchor="end" fill="currentColor" ` +
          'fill-opacity="0.55" font-size="9" font-family="monospace">' +
          `${spec.formatTick(yMax / 2)}</text>` +
        `<text x="${padL - 4}" y="${yFor(0) + 3}" text-anchor="end" fill="currentColor" ` +
          'fill-opacity="0.55" font-size="9" font-family="monospace">0</text>' +
        (p1Path
          ? `<path d="${p1Path}" fill="none" stroke="var(--ai-p1)" stroke-width="2" ` +
            'stroke-linejoin="round" />'
          : '') +
        (p2Path
          ? `<path d="${p2Path}" fill="none" stroke="var(--ai-p2)" stroke-width="1.75" ` +
            'stroke-dasharray="4 3" stroke-linejoin="round" />'
          : '') +
        `<line x1="${curX.toFixed(1)}" y1="${padT}" x2="${curX.toFixed(1)}" y2="${H - padB}" ` +
          'stroke="currentColor" stroke-opacity="0.35" stroke-width="1" />' +
        (curP1 !== undefined
          ? `<circle cx="${curX.toFixed(1)}" cy="${yFor(curP1).toFixed(1)}" r="3.5" ` +
            'fill="var(--ai-p1)" />'
          : '') +
        (curP2Plot !== undefined
          ? `<circle cx="${curX.toFixed(1)}" cy="${yFor(curP2Plot).toFixed(1)}" r="3" ` +
            'fill="var(--ai-p2)" />'
          : '') +
        '<g class="ai-chart-hover" visibility="hidden" pointer-events="none">' +
          `<line class="ai-chart-hover-line" x1="0" y1="${padT}" x2="0" y2="${H - padB}" ` +
            'stroke="currentColor" stroke-opacity="0.55" stroke-width="1" />' +
          '<circle class="ai-chart-hover-p1" cx="0" cy="0" r="3.5" fill="var(--ai-p1)" ' +
            'stroke="var(--bg-color)" stroke-width="1.25" visibility="hidden" />' +
          '<circle class="ai-chart-hover-p2" cx="0" cy="0" r="3" fill="var(--ai-p2)" ' +
            'stroke="var(--bg-color)" stroke-width="1.25" visibility="hidden" />' +
        '</g>' +
        `<text x="${padL}" y="${H - 4}" fill="currentColor" fill-opacity="0.55" ` +
          `font-size="9" font-family="monospace">${firstLabel}</text>` +
        (showCurLabel
          ? `<text x="${curX.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="currentColor" ` +
            `font-size="9" font-family="monospace">${curLabel}</text>`
          : '') +
        (points.length > 1
          ? `<text x="${W - padR}" y="${H - 4}" text-anchor="end" fill="currentColor" ` +
            `fill-opacity="0.55" font-size="9" font-family="monospace">${lastLabel}</text>`
          : '') +
        hits +
      '</svg>' +
      '<div class="ai-chart-tip hide" aria-hidden="true"></div>' +
    '</div>' +
  '</div>';
}

export function renderAiWinChartHtml(
  points: readonly arena.WinHistoryPoint[] | undefined,
  opts?: AiWinChartOptions
): string {
  if (!points || points.length === 0) return '';
  const available = AI_CHART_METRICS.filter(
    spec => points.some(pt => spec.pickP1(pt) !== undefined || spec.pickP2(pt) !== undefined)
  );
  if (available.length === 0) return '';

  const activeSpec = (opts?.metric
    ? available.find(s => s.id === opts.metric)
    : undefined) ?? available[0];
  const titleAttr = opts?.title ? ` title="${util.escapeHtml(opts.title)}"` : '';

  const headTabs = available
    .map((s, idx) =>
      (idx > 0 ? '<span class="muted">—</span>' : '') +
      `<button type="button" class="link-btn ai-metric-btn" data-ai-metric="${s.id}" ` +
      `aria-pressed="${s.id === activeSpec.id ? 'true' : 'false'}">${s.tabLabel}</button>`)
    .join('');
  const headLeft = available.length === 1
    ? `<span>${activeSpec.heading}</span>`
    : `<span class="ai-metric-tabs">${headTabs}</span>`;

  const renderLegend = (spec: AiMetricSpec): string => {
    const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
    const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
    const p1Clean = cleanAiSlotName(opts?.p1Name, 'P1');
    const p2Clean = cleanAiSlotName(opts?.p2Name, 'P2');
    const p1Tip = p1Clean
      ? ` title="${util.escapeHtml(`P1 (${p1Clean})`)}"`
      : '';
    const p2Tip = p2Clean
      ? ` title="${util.escapeHtml(`P2 (${p2Clean})`)}"`
      : '';
    const parts: string[] = [];
    if (hasP1) {
      parts.push(
        `<span class="ai-legend-item"${p1Tip}><span class="ai-swatch-p1"></span>` +
        `${spec.p1Legend}</span>`
      );
    }
    if (hasP2) {
      parts.push(
        `<span class="ai-legend-item"${p2Tip}><span class="ai-swatch-p2"></span>` +
        `${spec.p2Legend}</span>`
      );
    }
    return parts.join('');
  };

  const legendHtml = available.length === 1
    ? `<span class="ai-chart-legend">${renderLegend(activeSpec)}</span>`
    : available.map(s =>
      `<span class="ai-chart-legend ai-chart-view${s.id === activeSpec.id ? '' : ' hide'}" ` +
      `data-metric="${s.id}">${renderLegend(s)}</span>`).join('');

  const viewsHtml = available.map(s =>
    renderAiMetricViewHtml(s, points, opts, s.id !== activeSpec.id)).join('');

  return '<div class="ai-chart">' +
    `<div class="ai-chart-head"${titleAttr}>` +
      headLeft +
      legendHtml +
    '</div>' +
    viewsHtml +
  '</div>';
}

export function renderAiPanelHtml(
  p1Name: string,
  p2Name: string,
  p1Info: arena.PublicAgentInfo | undefined,
  p2Info: arena.PublicAgentInfo | undefined,
  winHistory: readonly arena.WinHistoryPoint[] | undefined,
  opts?: {
    showStrip?: boolean;
    activeTurn?: number;
    interactive?: boolean;
    integerWinPct?: boolean;
    p1Version?: string;
    p2Version?: string;
  }
): string {
  const showStrip = opts?.showStrip !== false;
  const hasInfo = Boolean(p1Info || p2Info);
  const hasChart = Boolean(winHistory && winHistory.length > 0);
  if (!hasInfo && !hasChart) return '';
  const p1Clean = cleanAiSlotName(p1Name, 'P1');
  const p2Clean = cleanAiSlotName(p2Name, 'P2');
  const p1Head = formatAiStripHead(p1Clean, opts?.p1Version, 'P1');
  const p2Head = formatAiStripHead(p2Clean, opts?.p2Version, 'P2');
  const p1Full = p1Clean ? (opts?.p1Version ? `${p1Clean} ${opts.p1Version}` : p1Clean) : '';
  const p2Full = p2Clean ? (opts?.p2Version ? `${p2Clean} ${opts.p2Version}` : p2Clean) : '';
  const stripHtml = showStrip && hasInfo
    ? '<div class="ai-strip">' +
        `<div class="ai-strip-side">${p1Head}${renderAiStatsHtml('p1', p1Info, opts)}</div>` +
        `<div class="ai-strip-side">${p2Head}${renderAiStatsHtml('p2', p2Info, opts)}</div>` +
      '</div>'
    : '';
  const barHtml = renderAiWinBarHtml(p1Full, p2Full, p1Info, p2Info, opts);
  const chartHtml = renderAiWinChartHtml(winHistory, {...opts, p1Name: p1Full, p2Name: p2Full});
  return stripHtml + barHtml + chartHtml;
}

export function buildAiPanelClientJs(): string {
  return `
    const escAi = s => String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

    const formatCompactCount = n => {
      if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
      if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
      return String(Math.round(n));
    };

    const formatWinPct = (w, integer) =>
      integer ? (Math.round(w * 100) + '%') : ((w * 100).toFixed(1) + '%');

    const renderAiStatsHtml = (slot, info, opts) => {
      if (!info) return '<span class="ai-silent">no /info telemetry</span>';
      const integer = Boolean(opts && opts.integerWinPct);
      const parts = [];
      if (typeof info.win === 'number') {
        parts.push(
          '<span>Win <span class="ai-win-' + slot + '">' + formatWinPct(info.win, integer) +
          '</span></span>'
        );
      }
      if (typeof info.depth === 'number') {
        const dText = typeof info.seldepth === 'number'
          ? (info.depth + '/' + info.seldepth)
          : String(info.depth);
        parts.push('<span>Depth <span class="ai-stat-val">' + dText + '</span></span>');
      } else if (typeof info.seldepth === 'number') {
        parts.push('<span>Seldepth <span class="ai-stat-val">' + info.seldepth + '</span></span>');
      }
      if (typeof info.nodes === 'number') {
        parts.push(
          '<span>Nodes <span class="ai-stat-val">' + formatCompactCount(info.nodes) +
          '</span></span>'
        );
      }
      if (typeof info.nps === 'number') {
        parts.push(
          '<span>NPS <span class="ai-stat-val">' + formatCompactCount(info.nps) + '</span></span>'
        );
      }
      if (parts.length === 0) return '<span class="ai-silent">no /info telemetry</span>';
      return parts.join('<span class="muted">·</span>');
    };

    const cleanAiSlotName = (name, slot) => {
      if (!name || name === 'P1' || name === 'P2') return '';
      const suffix = ' (' + slot + ')';
      return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    };

    const renderAiWinBarHtml = (p1Name, p2Name, p1Info, p2Info, opts) => {
      const hasP1 = Boolean(p1Info && typeof p1Info.win === 'number');
      const hasP2 = Boolean(p2Info && typeof p2Info.win === 'number');
      if (!hasP1 && !hasP2) return '';
      const integer = Boolean(opts && opts.integerWinPct);
      const p1Win = hasP1 ? p1Info.win : (1 - p2Info.win);
      const p2ViewOfP1 = hasP2 ? (1 - p2Info.win) : undefined;
      const fillPct = Math.max(3, Math.min(97, p1Win * 100));
      const p1Clean = cleanAiSlotName(p1Name, 'P1');
      const p2Clean = cleanAiSlotName(p2Name, 'P2');
      const p1BarLabel = p1Clean ? (p1Clean + ' (P1)') : 'P1';
      const p2BarLabel = p2Clean ? (p2Clean + ' (P2)') : 'P2';
      const p1MarkLabel = p1Clean || 'P1';
      const p2MarkLabel = p2Clean || 'P2';
      const tipParts = [];
      if (hasP1) tipParts.push(p1BarLabel + ': ' + formatWinPct(p1Info.win, integer));
      if (hasP2) tipParts.push(p2BarLabel + ': ' + formatWinPct(p2Info.win, integer));
      const markHtml = (hasP1 && hasP2 && p2ViewOfP1 !== undefined)
        ? '<div class="ai-winbar-mark" style="left:calc(' + (p2ViewOfP1 * 100).toFixed(1) +
          '% - 1.5px)" title="' + escAi(p2MarkLabel) + ' estimate of ' + escAi(p1MarkLabel) +
          ' win%: ' + formatWinPct(p2ViewOfP1, integer) + '"></div>'
        : '';
      return '<div class="ai-winbar-track" title="' + escAi(tipParts.join(' · ')) + '">' +
        '<div class="ai-winbar-fill" style="width:' + fillPct.toFixed(1) + '%"></div>' +
        '<div class="ai-winbar-mid" title="50%"></div>' +
        markHtml +
      '</div>';
    };

    const AI_CHART_METRICS = [
      {
        id: 'win',
        tabLabel: 'Win %',
        heading: 'Win probability',
        ariaLabel: 'Win probability by turn',
        p1Legend: 'P1 win%',
        p2Legend: '1−P2 win%',
        isWin: true,
        pickP1: pt => (typeof pt.p1 === 'number' ? pt.p1 : undefined),
        pickP2: pt => (typeof pt.p2 === 'number' ? pt.p2 : undefined),
        formatTick: v => String(Math.round(v * 100)),
        formatTip: (v, integer) => formatWinPct(v, integer),
      },
      {
        id: 'depth',
        tabLabel: 'Depth',
        heading: 'Search depth',
        ariaLabel: 'Search depth by turn',
        p1Legend: 'P1',
        p2Legend: 'P2',
        isWin: false,
        pickP1: pt => (typeof pt.p1Depth === 'number' ? pt.p1Depth : undefined),
        pickP2: pt => (typeof pt.p2Depth === 'number' ? pt.p2Depth : undefined),
        formatTick: v => String(Math.round(v)),
        formatTip: v => String(Math.round(v)),
      },
      {
        id: 'nodes',
        tabLabel: 'Nodes',
        heading: 'Search nodes',
        ariaLabel: 'Search nodes by turn',
        p1Legend: 'P1',
        p2Legend: 'P2',
        isWin: false,
        pickP1: pt => (typeof pt.p1Nodes === 'number' ? pt.p1Nodes : undefined),
        pickP2: pt => (typeof pt.p2Nodes === 'number' ? pt.p2Nodes : undefined),
        formatTick: v => formatCompactCount(v).replace(/\\.0+(?=[kM]$)/, ''),
        formatTip: v => formatCompactCount(v),
      },
      {
        id: 'nps',
        tabLabel: 'NPS',
        heading: 'Nodes / sec',
        ariaLabel: 'Nodes per second by turn',
        p1Legend: 'P1',
        p2Legend: 'P2',
        isWin: false,
        pickP1: pt => (typeof pt.p1Nps === 'number' ? pt.p1Nps : undefined),
        pickP2: pt => (typeof pt.p2Nps === 'number' ? pt.p2Nps : undefined),
        formatTick: v => formatCompactCount(v).replace(/\\.0+(?=[kM]$)/, ''),
        formatTip: v => formatCompactCount(v),
      },
    ];

    const niceAiAxisMax = (maxVal, isDepth) => {
      if (maxVal <= 0) return isDepth ? 2 : 10;
      if (isDepth) return Math.max(2, Math.ceil(maxVal / 2) * 2);
      if (maxVal < 2) return 2;
      const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
      const norm = maxVal / exp;
      const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
      return nice * exp;
    };

    const renderAiMetricViewHtml = (spec, points, opts, hidden) => {
      const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
      const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
      if (!hasP1 && !hasP2) return '';
      const W = opts && opts.compact ? 360 : 560;
      const H = 84, padL = spec.isWin ? 28 : 36, padR = 8, padT = 8, padB = 18;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const xFor = i => padL + (points.length <= 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
      let yMax = 1;
      if (!spec.isWin) {
        let rawMax = 0;
        for (let i = 0; i < points.length; i++) {
          const a = spec.pickP1(points[i]);
          const b = spec.pickP2(points[i]);
          if (a !== undefined && a > rawMax) rawMax = a;
          if (b !== undefined && b > rawMax) rawMax = b;
        }
        yMax = niceAiAxisMax(rawMax, spec.id === 'depth');
      }
      const yFor = val => padT + (1 - Math.max(0, Math.min(1, val / yMax))) * plotH;
      const buildPath = pick => {
        let d = '';
        let open = false;
        for (let i = 0; i < points.length; i++) {
          const val = pick(points[i]);
          if (val === undefined) {
            open = false;
            continue;
          }
          d += (open ? 'L' : 'M') + xFor(i).toFixed(1) + ',' + yFor(val).toFixed(1);
          open = true;
        }
        return d;
      };
      const p1Path = hasP1 ? buildPath(spec.pickP1) : '';
      const p2Path = hasP2
        ? buildPath(pt => {
          const v = spec.pickP2(pt);
          return v === undefined ? undefined : (spec.isWin ? 1 - v : v);
        })
        : '';
      let activeIdx = points.length - 1;
      if (opts && typeof opts.activeTurn === 'number') {
        activeIdx = 0;
        for (let i = 0; i < points.length; i++) {
          if (points[i].turn <= opts.activeTurn) activeIdx = i;
        }
      }
      const curPt = points[activeIdx];
      const curX = xFor(activeIdx);
      const curP1 = spec.pickP1(curPt);
      const curP2Raw = spec.pickP2(curPt);
      const curP2Plot = curP2Raw !== undefined ? (spec.isWin ? 1 - curP2Raw : curP2Raw) : undefined;
      const interactive = Boolean(opts && opts.interactive);
      const integer = Boolean(opts && opts.integerWinPct);
      const edge = k => k <= 0
        ? padL
        : k >= points.length
          ? (W - padR)
          : Number(((xFor(k - 1) + xFor(k)) / 2).toFixed(1));
      let hits = '';
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        const cx = xFor(i);
        const x0 = edge(i);
        const x1 = edge(i + 1);
        const rw = Math.max(0.1, x1 - x0);
        const tips = ['Turn ' + pt.turn];
        let dataAttrs = ' data-turn="' + pt.turn + '" data-x="' + cx.toFixed(1) + '"';
        const v1 = spec.pickP1(pt);
        const v2 = spec.pickP2(pt);
        if (v1 !== undefined) {
          const p1Text = spec.formatTip(v1, integer);
          tips.push('P1 ' + p1Text);
          dataAttrs += ' data-p1="' + p1Text + '" data-p1-y="' + yFor(v1).toFixed(1) + '"';
        }
        if (v2 !== undefined) {
          const p2Text = spec.formatTip(v2, integer);
          const v2Plot = spec.isWin ? 1 - v2 : v2;
          tips.push('P2 ' + p2Text);
          dataAttrs += ' data-p2="' + p2Text + '" data-p2-y="' + yFor(v2Plot).toFixed(1) + '"';
        }
        if (interactive) dataAttrs += ' data-seek-turn="' + pt.turn + '"';
        hits += '<rect class="ai-chart-hit"' + dataAttrs + ' x="' + x0.toFixed(1) + '" y="' +
          (padT - 4) + '" width="' + rw.toFixed(1) + '" height="' + (plotH + 8) +
          '" fill="transparent" aria-label="' + escAi(tips.join(' · ')) + '" />';
      }
      const showCurLabel = points.length > 2 && activeIdx > 0 && activeIdx < points.length - 1;
      return '<div class="ai-chart-view' + (hidden ? ' hide' : '') +
        '" data-metric="' + spec.id + '">' +
        '<div class="ai-chart-plot">' +
          '<svg class="ai-chart-svg" viewBox="0 0 ' + W + ' ' + H +
            '" data-pad-l="' + padL + '" role="img" ' +
            'aria-label="' + spec.ariaLabel + '">' +
            '<line x1="' + padL + '" y1="' + yFor(yMax) + '" x2="' + (W - padR) + '" y2="' +
              yFor(yMax) + '" stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />' +
            '<line x1="' + padL + '" y1="' + yFor(yMax / 2) + '" x2="' + (W - padR) + '" y2="' +
              yFor(yMax / 2) + '" stroke="currentColor" stroke-opacity="0.28" ' +
              'stroke-dasharray="3 3" stroke-width="1" />' +
            '<line x1="' + padL + '" y1="' + yFor(0) + '" x2="' + (W - padR) + '" y2="' +
              yFor(0) + '" stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />' +
            '<text x="' + (padL - 4) + '" y="' + (yFor(yMax) + 3) + '" text-anchor="end" ' +
              'fill="currentColor" fill-opacity="0.55" font-size="9" ' +
              'font-family="monospace">' + spec.formatTick(yMax) + '</text>' +
            '<text x="' + (padL - 4) + '" y="' + (yFor(yMax / 2) + 3) + '" text-anchor="end" ' +
              'fill="currentColor" fill-opacity="0.55" font-size="9" ' +
              'font-family="monospace">' + spec.formatTick(yMax / 2) + '</text>' +
            '<text x="' + (padL - 4) + '" y="' + (yFor(0) + 3) + '" text-anchor="end" ' +
              'fill="currentColor" fill-opacity="0.55" font-size="9" ' +
              'font-family="monospace">0</text>' +
            (p1Path
              ? '<path d="' + p1Path + '" fill="none" stroke="var(--ai-p1)" stroke-width="2" ' +
                'stroke-linejoin="round" />'
              : '') +
            (p2Path
              ? '<path d="' + p2Path + '" fill="none" stroke="var(--ai-p2)" stroke-width="1.75" ' +
                'stroke-dasharray="4 3" stroke-linejoin="round" />'
              : '') +
            '<line x1="' + curX.toFixed(1) + '" y1="' + padT + '" x2="' + curX.toFixed(1) +
              '" y2="' + (H - padB) + '" stroke="currentColor" stroke-opacity="0.35" ' +
              'stroke-width="1" />' +
            (curP1 !== undefined
              ? '<circle cx="' + curX.toFixed(1) + '" cy="' + yFor(curP1).toFixed(1) +
                '" r="3.5" fill="var(--ai-p1)" />'
              : '') +
            (curP2Plot !== undefined
              ? '<circle cx="' + curX.toFixed(1) + '" cy="' + yFor(curP2Plot).toFixed(1) +
                '" r="3" fill="var(--ai-p2)" />'
              : '') +
            '<g class="ai-chart-hover" visibility="hidden" pointer-events="none">' +
              '<line class="ai-chart-hover-line" x1="0" y1="' + padT + '" x2="0" y2="' +
                (H - padB) + '" stroke="currentColor" stroke-opacity="0.55" stroke-width="1" />' +
              '<circle class="ai-chart-hover-p1" cx="0" cy="0" r="3.5" fill="var(--ai-p1)" ' +
                'stroke="var(--bg-color)" stroke-width="1.25" visibility="hidden" />' +
              '<circle class="ai-chart-hover-p2" cx="0" cy="0" r="3" fill="var(--ai-p2)" ' +
                'stroke="var(--bg-color)" stroke-width="1.25" visibility="hidden" />' +
            '</g>' +
            '<text x="' + padL + '" y="' + (H - 4) + '" fill="currentColor" fill-opacity="0.55" ' +
              'font-size="9" font-family="monospace">T' + points[0].turn + '</text>' +
            (showCurLabel
              ? '<text x="' + curX.toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle" ' +
                'fill="currentColor" font-size="9" font-family="monospace">T' + curPt.turn +
                '</text>'
              : '') +
            (points.length > 1
              ? '<text x="' + (W - padR) + '" y="' + (H - 4) + '" text-anchor="end" ' +
                'fill="currentColor" fill-opacity="0.55" font-size="9" font-family="monospace">T' +
                points[points.length - 1].turn + '</text>'
              : '') +
            hits +
          '</svg>' +
          '<div class="ai-chart-tip hide" aria-hidden="true"></div>' +
        '</div>' +
      '</div>';
    };

    const renderAiWinChartHtml = (points, opts) => {
      if (!Array.isArray(points) || points.length === 0) return '';
      const available = AI_CHART_METRICS.filter(
        s => points.some(pt => s.pickP1(pt) !== undefined || s.pickP2(pt) !== undefined)
      );
      if (available.length === 0) return '';
      const activeSpec = (opts && opts.metric
        ? available.find(s => s.id === opts.metric)
        : undefined) || available[0];
      const titleAttr = opts && opts.title ? ' title="' + escAi(opts.title) + '"' : '';
      const headLeft = available.length === 1
        ? '<span>' + activeSpec.heading + '</span>'
        : '<span class="ai-metric-tabs">' + available.map((s, idx) =>
          (idx > 0 ? '<span class="muted">—</span>' : '') +
          '<button type="button" class="link-btn ai-metric-btn" data-ai-metric="' + s.id +
          '" aria-pressed="' + (s.id === activeSpec.id ? 'true' : 'false') + '">' +
          s.tabLabel + '</button>'
        ).join('') + '</span>';
      const renderLegend = spec => {
        const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
        const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
        const p1Clean = cleanAiSlotName(opts && opts.p1Name, 'P1');
        const p2Clean = cleanAiSlotName(opts && opts.p2Name, 'P2');
        const p1Tip = p1Clean
          ? ' title="' + escAi('P1 (' + p1Clean + ')') + '"'
          : '';
        const p2Tip = p2Clean
          ? ' title="' + escAi('P2 (' + p2Clean + ')') + '"'
          : '';
        const parts = [];
        if (hasP1) {
          parts.push(
            '<span class="ai-legend-item"' + p1Tip + '><span class="ai-swatch-p1"></span>' +
            spec.p1Legend + '</span>'
          );
        }
        if (hasP2) {
          parts.push(
            '<span class="ai-legend-item"' + p2Tip + '><span class="ai-swatch-p2"></span>' +
            spec.p2Legend + '</span>'
          );
        }
        return parts.join('');
      };
      const legendHtml = available.length === 1
        ? '<span class="ai-chart-legend">' + renderLegend(activeSpec) + '</span>'
        : available.map(s =>
          '<span class="ai-chart-legend ai-chart-view' +
          (s.id === activeSpec.id ? '' : ' hide') + '" data-metric="' + s.id + '">' +
          renderLegend(s) + '</span>'
        ).join('');
      const viewsHtml = available.map(s =>
        renderAiMetricViewHtml(s, points, opts, s.id !== activeSpec.id)
      ).join('');
      return '<div class="ai-chart">' +
        '<div class="ai-chart-head"' + titleAttr + '>' +
          headLeft +
          legendHtml +
        '</div>' +
        viewsHtml +
      '</div>';
    };

    if (!window.__pkmnAiChartHover) {
      window.__pkmnAiChartHover = true;
      let activeHoverPlot = null;
      const clearChartHover = () => {
        if (!activeHoverPlot) return;
        const g = activeHoverPlot.querySelector('.ai-chart-hover');
        const tip = activeHoverPlot.querySelector('.ai-chart-tip');
        if (g) g.setAttribute('visibility', 'hidden');
        if (tip) tip.classList.add('hide');
        activeHoverPlot = null;
      };
      const showChartHover = hit => {
        const plot = hit.closest('.ai-chart-plot');
        if (!plot) return;
        if (activeHoverPlot && activeHoverPlot !== plot) clearChartHover();
        activeHoverPlot = plot;
        const svg = plot.querySelector('.ai-chart-svg');
        const g = plot.querySelector('.ai-chart-hover');
        const tip = plot.querySelector('.ai-chart-tip');
        if (!svg || !g || !tip) return;
        const x = hit.getAttribute('data-x');
        const turn = hit.getAttribute('data-turn');
        const p1 = hit.getAttribute('data-p1');
        const p1y = hit.getAttribute('data-p1-y');
        const p2 = hit.getAttribute('data-p2');
        const p2y = hit.getAttribute('data-p2-y');
        const line = g.querySelector('.ai-chart-hover-line');
        const c1 = g.querySelector('.ai-chart-hover-p1');
        const c2 = g.querySelector('.ai-chart-hover-p2');
        if (line && x) {
          line.setAttribute('x1', x);
          line.setAttribute('x2', x);
        }
        if (c1) {
          if (p1 && p1y) {
            c1.setAttribute('cx', x);
            c1.setAttribute('cy', p1y);
            c1.setAttribute('visibility', 'visible');
          } else {
            c1.setAttribute('visibility', 'hidden');
          }
        }
        if (c2) {
          if (p2 && p2y) {
            c2.setAttribute('cx', x);
            c2.setAttribute('cy', p2y);
            c2.setAttribute('visibility', 'visible');
          } else {
            c2.setAttribute('visibility', 'hidden');
          }
        }
        g.setAttribute('visibility', 'visible');
        const parts = ['<span class="ai-chart-tip-turn">Turn ' + escAi(turn) + '</span>'];
        if (p1) parts.push('<span>P1 <span class="ai-win-p1">' + escAi(p1) + '</span></span>');
        if (p2) parts.push('<span>P2 <span class="ai-win-p2">' + escAi(p2) + '</span></span>');
        tip.innerHTML = parts.join('<span class="muted">·</span>');
        tip.classList.remove('hide');
        const vb = svg.viewBox && svg.viewBox.baseVal;
        const svgW = vb && vb.width ? vb.width : 560;
        const plotW = plot.clientWidth;
        const tipW = tip.offsetWidth;
        const cxPx = (Number(x) / svgW) * plotW;
        const padLVal = Number(svg.getAttribute('data-pad-l')) || 28;
        const padLPx = (padLVal / svgW) * plotW;
        const gap = 8;
        let left = cxPx + gap;
        if (left + tipW > plotW) left = cxPx - gap - tipW;
        const minLeft = padLPx + tipW <= plotW ? padLPx : 0;
        left = Math.max(minLeft, Math.min(plotW - tipW, left));
        tip.style.left = Math.round(left) + 'px';
      };
      document.addEventListener('pointerover', ev => {
        const hit = ev.target && ev.target.closest ? ev.target.closest('.ai-chart-hit') : null;
        if (hit) {
          showChartHover(hit);
        } else if (activeHoverPlot) {
          clearChartHover();
        }
      });
      document.addEventListener('pointerout', ev => {
        if (!ev.relatedTarget) clearChartHover();
      });
      document.documentElement.addEventListener('pointerleave', clearChartHover);
      document.addEventListener('click', ev => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('.ai-metric-btn') : null;
        if (!btn) return;
        const metric = btn.getAttribute('data-ai-metric');
        const chart = btn.closest('.ai-chart');
        if (!metric || !chart) return;
        clearChartHover();
        chart.querySelectorAll('.ai-metric-btn').forEach(b => {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
        chart.querySelectorAll('.ai-chart-view').forEach(v => {
          v.classList.toggle('hide', v.getAttribute('data-metric') !== metric);
        });
        const panel = chart.closest('.ai-panel');
        if (panel) panel.dataset.aiMetric = metric;
      });
    }

    const buildAiChartHistory = tele => {
      const out = [];
      for (let i = 0; i < tele.length; i++) {
        const p1 = tele[i].p1;
        const p2 = tele[i].p2;
        const pt = {turn: tele[i].turn};
        let any = false;
        if (p1 && typeof p1.win === 'number') { pt.p1 = p1.win; any = true; }
        if (p2 && typeof p2.win === 'number') { pt.p2 = p2.win; any = true; }
        if (p1 && typeof p1.depth === 'number') { pt.p1Depth = p1.depth; any = true; }
        if (p2 && typeof p2.depth === 'number') { pt.p2Depth = p2.depth; any = true; }
        if (p1 && typeof p1.nodes === 'number') { pt.p1Nodes = p1.nodes; any = true; }
        if (p2 && typeof p2.nodes === 'number') { pt.p2Nodes = p2.nodes; any = true; }
        if (p1 && typeof p1.nps === 'number') { pt.p1Nps = p1.nps; any = true; }
        if (p2 && typeof p2.nps === 'number') { pt.p2Nps = p2.nps; any = true; }
        if (any) out.push(pt);
      }
      return out;
    };

    const formatAiStripHead = (name, version, slot) => {
      const clean = cleanAiSlotName(name, slot);
      if (!clean) return '<span class="ai-slot-tag">' + slot + '</span>';
      const verHtml = version ? ' <code class="muted">' + escAi(version) + '</code>' : '';
      return '<span class="ai-slot-head"><span class="ai-slot-tag">' + slot + '</span> ' +
        '<span class="ai-slot-name">' + escAi(clean) + '</span>' + verHtml + '</span>';
    };

    const renderAiPanelHtml = (p1Name, p2Name, p1Info, p2Info, winHistory, opts) => {
      const showStrip = !opts || opts.showStrip !== false;
      const hasInfo = Boolean(p1Info || p2Info);
      const hasChart = Array.isArray(winHistory) && winHistory.length > 0;
      if (!hasInfo && !hasChart) return '';
      const p1Ver = opts && opts.p1Version;
      const p2Ver = opts && opts.p2Version;
      const p1Clean = cleanAiSlotName(p1Name, 'P1');
      const p2Clean = cleanAiSlotName(p2Name, 'P2');
      const p1Head = formatAiStripHead(p1Clean, p1Ver, 'P1');
      const p2Head = formatAiStripHead(p2Clean, p2Ver, 'P2');
      const p1Full = p1Clean ? (p1Ver ? (p1Clean + ' ' + p1Ver) : p1Clean) : '';
      const p2Full = p2Clean ? (p2Ver ? (p2Clean + ' ' + p2Ver) : p2Clean) : '';
      const stripHtml = (showStrip && hasInfo)
        ? '<div class="ai-strip">' +
            '<div class="ai-strip-side">' + p1Head + renderAiStatsHtml('p1', p1Info, opts) +
              '</div>' +
            '<div class="ai-strip-side">' + p2Head + renderAiStatsHtml('p2', p2Info, opts) +
              '</div>' +
          '</div>'
        : '';
      const chartOpts = opts
        ? Object.assign({}, opts, {p1Name: p1Full, p2Name: p2Full})
        : {p1Name: p1Full, p2Name: p2Full};
      return stripHtml +
        renderAiWinBarHtml(p1Full, p2Full, p1Info, p2Info, opts) +
        renderAiWinChartHtml(winHistory, chartOpts);
    };

    const extractAiTelemetryFromLines = lines => {
      if (!Array.isArray(lines) || lines.length === 0) return [];
      const byTurn = new Map();
      let curTurn = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = String(lines[i] || '');
        if (line.indexOf('|turn|') === 0) {
          const n = parseInt(line.slice(6), 10);
          if (Number.isInteger(n) && n >= 0) curTurn = n;
          continue;
        }
        if (line.indexOf('|ai|') !== 0) continue;
        const slot = line.slice(4, 6);
        if ((slot !== 'p1' && slot !== 'p2') || line[6] !== '|') continue;
        try {
          const parsed = JSON.parse(line.slice(7));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const info = {};
          let hasDisplayField = false;
          for (const k of ['win', 'depth', 'seldepth', 'nodes', 'nps']) {
            if (typeof parsed[k] === 'number') {
              info[k] = parsed[k];
              hasDisplayField = true;
            }
          }
          if (!hasDisplayField) continue;
          let entry = byTurn.get(curTurn);
          if (!entry) {
            entry = {turn: curTurn};
            byTurn.set(curTurn, entry);
          }
          entry[slot] = info;
        } catch {}
      }
      return Array.from(byTurn.values()).sort((a, b) => a.turn - b.turn);
    };
  `;
}

export const VIEWER_RANDBATS_REPLY_JS = `
      if (
        data.type === 'randbats' &&
        typeof data.format === 'string' &&
        /^[a-z0-9]+$/.test(data.format)
      ) {
        const format = data.format;
        fetch('/arena/viewer/randbats/' + format + '.json')
          .then(res => (res.ok ? res.json() : null))
          .then(payload => {
            if (payload) {
              postToFrame(matchedFrame, {type: 'randbats', format, data: payload});
            } else {
              postToFrame(matchedFrame, {type: 'randbats-error', format});
            }
          })
          .catch(() => {
            postToFrame(matchedFrame, {type: 'randbats-error', format});
          });
        return;
      }`;

export function buildBattleDetailClientJs(): string {
  return `
    const esc = s => String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

    const relTime = (nowSec, ts) => {
      const diff = Math.max(0, nowSec - ts);
      if (diff < 60) return diff + 's ago';
      if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
      if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
      return Math.floor(diff / 86400) + 'd ago';
    };

    const localTimestamp = ts => pkmnTime.timestamp(ts);
    ${util.FORMAT_ELAPSED_SCRIPT}

    const resolveAgentHref = (slug, hash) => {
      if (!slug) return '';
      const base = Object.prototype.hasOwnProperty.call(agentLinks, slug)
        ? agentLinks[slug]
        : '/projects/' + encodeURIComponent(slug) + '/';
      if (!base || !hash || base.includes('#')) return base;
      return base + '#' + encodeURIComponent(String(hash).toLowerCase());
    };

    const renderAgent = (agent, bold, hash) => {
      const inner = bold ? '<strong>' + esc(agent.name) + '</strong>' : esc(agent.name);
      const href = resolveAgentHref(agent.slug, hash);
      const link = href ? '<a href="' + esc(href) + '" class="subtle">' + inner + '</a>' : inner;
      return link + ' <code class="muted">' + esc(agent.version) + '</code>';
    };

    const formatEloDeltaHtml = p => {
      if (!p || typeof p.eloBefore !== 'number' || typeof p.eloAfter !== 'number') return '';
      const d = p.eloAfter - p.eloBefore;
      if (d === 0) return '';
      const tip = p.eloBefore + ' \\u2192 ' + p.eloAfter;
      return d > 0
        ? ' <span class="elo-delta yes" title="' + tip + '">+' + d + '</span>'
        : ' <span class="elo-delta no" title="' + tip + '">' + d + '</span>';
    };

    const isFaultReason = r => {
      const norm = String(r || '').trim().toLowerCase();
      return Boolean(norm) &&
        norm !== 'normal' &&
        norm !== 'win' &&
        norm !== 'tie' &&
        norm !== 'turn-limit' &&
        !/^tie-\\d+-turns$/.test(norm);
    };

    const formatEndReason = reason => {
      const norm = String(reason || '').trim().toLowerCase();
      if (!norm || norm === 'normal' || norm === 'win') {
        return {
          html: '<span class="muted">Normal</span>',
          label: 'Normal',
          abnormal: false,
          show: false,
        };
      }
      if (norm === 'tie') {
        return {
          html: '<span class="muted">Tie</span>',
          label: 'Tie',
          abnormal: false,
          show: false,
        };
      }
      if (norm === 'turn-limit' || /^tie-\\d+-turns$/.test(norm)) {
        return {
          html: '<span class="muted">Turn limit</span>',
          label: 'Turn limit',
          abnormal: false,
          show: true,
        };
      }
      if (norm === 'timeout') {
        return {
          html: '<span class="no">Timeout</span>',
          label: 'Timeout',
          abnormal: true,
          show: true,
        };
      }
      if (norm === 'crash') {
        return {
          html: '<span class="no">Crash</span>',
          label: 'Crash',
          abnormal: true,
          show: true,
        };
      }
      if (norm === 'oom') {
        return {
          html: '<span class="no">OOM</span>',
          label: 'OOM',
          abnormal: true,
          show: true,
        };
      }
      if (norm === 'invalid-choice') {
        return {
          html: '<span class="no">3&times; Invalid Choice</span>',
          label: '3x Invalid Choice',
          abnormal: true,
          show: true,
        };
      }
      return {
        html: '<span class="no">' + esc(reason) + '</span>',
        label: reason,
        abnormal: true,
        show: true,
      };
    };

    const sideDisplayLabels = (p1, p2) => {
      const n1 = (p1 && p1.name) || 'P1';
      const n2 = (p2 && p2.name) || 'P2';
      const civilWar = Boolean(
        n1 === n2 && p1 && p2 && p1.version && p2.version && p1.version !== p2.version
      );
      return {
        p1: civilWar ? {name: n1, version: p1.version} : {name: n1},
        p2: civilWar ? {name: n2, version: p2.version} : {name: n2},
      };
    };

    const sideLabelText = side => side.version ? (side.name + ' ' + side.version) : side.name;

    const renderSideLabelHtml = (side, bold) => {
      const nameHtml = bold ? '<strong>' + esc(side.name) + '</strong>' : esc(side.name);
      return side.version
        ? nameHtml + ' <code class="muted">' + esc(side.version) + '</code>'
        : nameHtml;
    };

    const swapWinHistory = points => {
      if (!Array.isArray(points) || points.length === 0) return undefined;
      return points.map(pt => {
        const out = {turn: pt.turn};
        if (typeof pt.p2 === 'number') out.p1 = pt.p2;
        if (typeof pt.p1 === 'number') out.p2 = pt.p1;
        if (typeof pt.p2Depth === 'number') out.p1Depth = pt.p2Depth;
        if (typeof pt.p1Depth === 'number') out.p2Depth = pt.p1Depth;
        if (typeof pt.p2Nodes === 'number') out.p1Nodes = pt.p2Nodes;
        if (typeof pt.p1Nodes === 'number') out.p2Nodes = pt.p1Nodes;
        if (typeof pt.p2Nps === 'number') out.p1Nps = pt.p2Nps;
        if (typeof pt.p1Nps === 'number') out.p2Nps = pt.p1Nps;
        return out;
      });
    };

    const formatPoolCode = (label, author, p1Name, p2Name, swapped) => {
      if (!label) return '';
      if (label === 'P1' || label === 'P2') {
        const seatKnown = swapped ? (label === 'P1' ? 'P2' : 'P1') : label;
        const ownerName = label === 'P1' ? p1Name : p2Name;
        const otherName = label === 'P1' ? p2Name : p1Name;
        const tip = 'Known to ' + seatKnown + ' (' + ownerName + ') — drawn from ' + ownerName +
          "'s submitted seasonal pool (unknown to " + otherName + ')';
        return '<span class="battle-detail-metric" title="' + esc(tip) +
          '">Team: ' + seatKnown + ' Known</span>';
      }
      const knownTo = label.startsWith('P1:')
        ? 'P1'
        : label.startsWith('P2:')
          ? 'P2'
          : '';
      const hash = knownTo ? label.slice(3) : label;
      let tip;
      if (knownTo === 'P1' || knownTo === 'P2') {
        const seatKnown = swapped ? (knownTo === 'P1' ? 'P2' : 'P1') : knownTo;
        const ownerName = knownTo === 'P1' ? p1Name : p2Name;
        const otherName = knownTo === 'P1' ? p2Name : p1Name;
        tip = 'Known to ' + seatKnown + ' (' + ownerName + ') — drawn from ' + ownerName +
          "'s submitted seasonal pool (unknown to " + otherName + ')';
      } else if (author) {
        tip = 'Submitted by ' + author + ' — unknown to both players (drawn from ' + author +
          "'s submitted seasonal pool)";
      } else {
        tip = 'Unknown to both players — drawn from a third-party competitor seasonal pool';
      }
      const authorPart = author ? esc(author) + ' ' : '';
      return '<span title="' + esc(tip) + '">Team: ' + authorPart +
        '<code>' + esc(hash) + '</code></span>';
    };

    const resultParts = cat => {
      if (cat === 'WW') return {p1Win: true, p2Win: false, html: '<strong>2</strong>–0'};
      if (cat === 'WT' || cat === 'TW') {
        return {p1Win: true, p2Win: false, html: '<strong>1.5</strong>–0.5'};
      }
      if (cat === 'LL') return {p1Win: false, p2Win: true, html: '0–<strong>2</strong>'};
      if (cat === 'LT' || cat === 'TL') {
        return {p1Win: false, p2Win: true, html: '0.5–<strong>1.5</strong>'};
      }
      return {p1Win: false, p2Win: false, html: '1–1'};
    };

    const formatGameWinnerHtml = (outcome, p1Side, p2Side) => {
      if (outcome === 'W') {
        return '<span class="yes">' + esc(p1Side.name) + '</span>' +
          (p1Side.version ? ' <code class="muted">' + esc(p1Side.version) + '</code>' : '') +
          ' won';
      }
      if (outcome === 'L') {
        return '<span class="yes">' + esc(p2Side.name) + '</span>' +
          (p2Side.version ? ' <code class="muted">' + esc(p2Side.version) + '</code>' : '') +
          ' won';
      }
      return '<span class="muted">Tie</span>';
    };

    const formatGamePlayerTelemetryHtml = p => {
      const meanMillis = Math.round(p.meanTurnMillis || 0);
      const bankSeconds = Math.round(p.bankSeconds || 0);
      const ramStr = Math.round(p.peakRam || 0).toLocaleString('en-US') + ' MiB';
      const cpuHtml = (typeof p.cpuCores === 'number' && p.cpuCores > 0)
        ? '<span class="battle-detail-metric"' +
          ' title="Host-measured CPU utilization (effective cores)"><tt>' +
          p.cpuCores.toFixed(1) + '</tt> CPU</span>'
        : '';
      const gpuHtml = (typeof p.gpuPercent === 'number' && Math.round(p.gpuPercent) > 0)
        ? '<span class="battle-detail-metric"' +
          ' title="Host-measured Metal GPU utilization"><tt>' +
          Math.round(p.gpuPercent) + '%</tt> GPU</span>'
        : '';
      const parenParts = [];
      if (p.initMillis !== undefined) {
        parenParts.push(
          '<span class="battle-detail-metric"><tt>' + Math.round(p.initMillis) +
          ' ms</tt> init</span>'
        );
      }
      if (p.teamPreviewMillis !== undefined) {
        parenParts.push(
          '<span class="battle-detail-metric"><tt>' + Math.round(p.teamPreviewMillis) +
          ' ms</tt> preview</span>'
        );
      }
      const parenHtml = parenParts.length > 0
        ? ' <span class="muted">(' + parenParts.join(' · ') + ')</span>'
        : '';
      return '<span class="battle-detail-telemetry">' +
        '<span class="telemetry-group">' +
        '<span><tt>' + meanMillis + ' ms/turn</tt>' + parenHtml + '</span>' +
        '<span class="battle-detail-metric">Bank <tt>' + bankSeconds + 's</tt></span>' +
        '</span>' +
        '<span class="telemetry-group">' +
        '<span class="battle-detail-metric">RAM <tt>' + ramStr + '</tt></span>' +
        cpuHtml + gpuHtml +
        '</span></span>';
    };

    const renderPokemonOrbsHtml = pokemon => {
      if (!Array.isArray(pokemon) || pokemon.length === 0) return '';
      let orbs = '';
      for (let i = 0; i < pokemon.length; i++) {
        const m = pokemon[i];
        if (!m || typeof m !== 'object') continue;
        const pct = Math.max(0, Math.min(100, Math.round(Number(m.percent) || 0)));
        const color = (
          m.color === 'yellow' || m.color === 'red' || m.color === 'fainted'
        )
          ? m.color
          : 'green';
        const tip = pct + '%';
        orbs += '<span class="hp-orb-item"><span class="hp-orb ' + color + '" title="' + tip +
          '" role="img" aria-label="' + tip + '">&#9679;</span>' +
          '<span class="hp-pct" aria-hidden="true">' + tip + '</span></span>';
      }
      return orbs ? '<span class="hp-orbs" aria-label="Pokémon health">' + orbs + '</span>' : '';
    };

    const HP_PCT_KEY = 'pkmn-live-hp-percent';
    const setShowHpPercent = show => {
      document.documentElement.classList.toggle('show-hp-pct', show);
      const toggle = document.getElementById('live-hp-pct');
      if (toggle) toggle.checked = show;
      try {
        if (show) localStorage.setItem(HP_PCT_KEY, '1');
        else localStorage.removeItem(HP_PCT_KEY);
      } catch {}
    };
    {
      let showHp = false;
      try {
        showHp = localStorage.getItem(HP_PCT_KEY) === '1';
      } catch {}
      document.documentElement.classList.toggle('show-hp-pct', showHp);
      const toggle = document.getElementById('live-hp-pct');
      if (toggle) {
        toggle.checked = showHp;
        toggle.addEventListener('change', () => {
          setShowHpPercent(toggle.checked);
        });
      }
      document.addEventListener('click', e => {
        if (e.target && e.target.closest && e.target.closest('.hp-orbs')) {
          setShowHpPercent(!document.documentElement.classList.contains('show-hp-pct'));
        }
      });
    }

    const renderMatchDetailSideLineHtml = (labelHtml, side) => {
      const orbsHtml = renderPokemonOrbsHtml(side && side.pokemon);
      const headHtml = orbsHtml
        ? '<div class="battle-detail-side">' + labelHtml + orbsHtml + '</div>'
        : labelHtml;
      return '<div class="battle-detail-line">' +
        headHtml +
        formatGamePlayerTelemetryHtml(side) +
      '</div>';
    };

    ${buildAiPanelClientJs()}

    const renderMatchDetailHtml = (m, hideLadder) => {
      const labels = sideDisplayLabels(m.p1, m.p2);
      const p1Side = labels.p1;
      const p2Side = labels.p2;
      const p1Text = sideLabelText(p1Side);
      const p2Text = sideLabelText(p2Side);

      const [g1, g2] = m.games;
      const end1 = formatEndReason(g1.endReason);
      const end2 = formatEndReason(g2.endReason);

      const t1CodeG1 = formatPoolCode(m.p1.teamLabel, m.p1.teamAuthor, p1Text, p2Text, false);
      const t2CodeG1 = formatPoolCode(m.p2.teamLabel, m.p2.teamAuthor, p1Text, p2Text, false);
      const t1CodeG2 = formatPoolCode(m.p1.teamLabel, m.p1.teamAuthor, p1Text, p2Text, true);
      const t2CodeG2 = formatPoolCode(m.p2.teamLabel, m.p2.teamAuthor, p1Text, p2Text, true);

      const replayAttrs = (g1.logHref || g2.logHref)
        ? ' data-match-id="' + esc(m.id) +
          '" data-p1-name="' + esc(p1Side.name) +
          '" data-p2-name="' + esc(p2Side.name) + '"' +
          (p1Side.version ? ' data-p1-version="' + esc(p1Side.version) + '"' : '') +
          (p2Side.version ? ' data-p2-version="' + esc(p2Side.version) + '"' : '') +
          (g1.logHref ? ' data-g1-log="' + esc(g1.logHref) + '"' : '') +
          (g2.logHref ? ' data-g2-log="' + esc(g2.logHref) + '"' : '')
        : '';

      const g1OutcomePrefix = formatGameWinnerHtml(g1.outcome, p1Side, p2Side) + ' · ';
      const g2OutcomePrefix = formatGameWinnerHtml(g2.outcome, p1Side, p2Side) + ' · ';
      const g1EndSuffix = end1.show ? (' · ' + end1.html) : '';
      const g2EndSuffix = end2.show ? (' · ' + end2.html) : '';

      const ladderMetaPrefix = !hideLadder && m.ladderHref && m.ladderName
        ? '<a href="' + esc(m.ladderHref) + '" class="subtle"><tt><strong>' +
          esc(m.ladderName) + '</strong></tt></a> · '
        : '';

      const coarseChart = m.teamMode !== 'random';
      const chartTitle = coarseChart
        ? (m.teamMode === 'pools' && m.ladderStatus !== 'settling' && m.ladderStatus !== 'archived'
          ? 'Win probability is rounded and slightly jittered on private-team ladders; ' +
            'exact replays are published once the ladder stops accepting entries'
          : 'Win probability is rounded and slightly jittered on private-team ladders')
        : undefined;
      const g1ChartOpts = {
        integerWinPct: coarseChart,
        compact: true,
        title: chartTitle,
        p1Name: p1Text,
        p2Name: p2Text,
      };
      const g2ChartOpts = {
        integerWinPct: coarseChart,
        compact: true,
        title: chartTitle,
        p1Name: p2Text,
        p2Name: p1Text,
      };
      const g1ChartHtml = !g1.logHref ? renderAiWinChartHtml(g1.winHistory, g1ChartOpts) : '';
      const g2ChartHtml = !g2.logHref
        ? renderAiWinChartHtml(swapWinHistory(g2.winHistory), g2ChartOpts)
        : '';

      const formatSeatLabel = (seat, side, won, teamCode) =>
        '<span><tt>' + seat + '</tt> ' +
        renderSideLabelHtml(side, won) +
        (teamCode ? ' · ' + teamCode : '') + '</span>';

      const durSuffix = (typeof m.durationSeconds === 'number' && m.durationSeconds > 0)
        ? ' · <span class="muted" title="' +
          (m.durationEstimated ? 'Estimated match wall time' : 'Match wall time') +
          '"><tt>' + (m.durationEstimated ? '~' : '') +
          formatElapsed(m.durationSeconds) + '</tt></span>'
        : '';

      return '<div class="battle-detail"' + replayAttrs + '>' +
        '<div class="battle-detail-meta">' +
          '<span>' + ladderMetaPrefix +
            '<time class="muted" data-epoch="' + m.completedAt + '">' +
              esc(localTimestamp(m.completedAt)) +
            '</time>' + durSuffix +
          '</span>' +
        '</div>' +
        '<div class="battle-detail-grid">' +
          '<div class="battle-detail-card">' +
            '<div class="battle-detail-title">' +
              '<span>Game 1</span>' +
              '<span class="battle-detail-sub">' + g1OutcomePrefix +
                '<tt>' + g1.turns + ' turns</tt>' + g1EndSuffix +
              '</span>' +
            '</div>' +
            renderMatchDetailSideLineHtml(
              formatSeatLabel('P1', p1Side, g1.outcome === 'W', t1CodeG1),
              g1.p1
            ) +
            renderMatchDetailSideLineHtml(
              formatSeatLabel('P2', p2Side, g1.outcome === 'L', t2CodeG1),
              g1.p2
            ) +
            g1ChartHtml +
          '</div>' +
          '<div class="battle-detail-card">' +
            '<div class="battle-detail-title">' +
              '<span>Game 2 <span class="battle-detail-swap" ' +
                'title="Showdown seats and teams swapped for fairness">&#8644;</span></span>' +
              '<span class="battle-detail-sub">' + g2OutcomePrefix +
                '<tt>' + g2.turns + ' turns</tt>' + g2EndSuffix +
              '</span>' +
            '</div>' +
            renderMatchDetailSideLineHtml(
              formatSeatLabel('P1', p2Side, g2.outcome === 'L', t1CodeG2),
              g2.p2
            ) +
            renderMatchDetailSideLineHtml(
              formatSeatLabel('P2', p1Side, g2.outcome === 'W', t2CodeG2),
              g2.p1
            ) +
            g2ChartHtml +
          '</div>' +
        '</div>' +
      '</div>';
    };

    const renderReplayAiPanel = (slot, activeTurn) => {
      const panel = slot && slot.querySelector('.replay-ai-panel');
      if (!panel) return;
      const tele = Array.isArray(slot._aiTelemetry) ? slot._aiTelemetry : [];
      if (tele.length === 0) {
        panel.innerHTML = '';
        panel.classList.add('hide');
        return;
      }
      let snap = tele[0];
      const target = typeof activeTurn === 'number' ? activeTurn : tele[0].turn;
      for (let i = 0; i < tele.length; i++) {
        if (tele[i].turn <= target) snap = tele[i];
      }
      const winHistory = buildAiChartHistory(tele);
      const html = renderAiPanelHtml(
        slot._aiSeat1 || 'P1',
        slot._aiSeat2 || 'P2',
        snap.p1,
        snap.p2,
        winHistory,
        {
          activeTurn: snap.turn,
          interactive: true,
          metric: panel.dataset.aiMetric,
          p1Version: slot._aiSeat1Ver,
          p2Version: slot._aiSeat2Ver,
        }
      );
      panel.innerHTML = html;
      panel.classList.toggle('hide', !html);
    };

    const SPEED_KEY = 'pkmn-viewer-speed';
    const VALID_SPEEDS = {slow: 1, normal: 1, fast: 1, hyperfast: 1};

    const postToFrame = (frameEl, msg) => {
      if (frameEl && frameEl.contentWindow) {
        frameEl.contentWindow.postMessage(msg, '*');
      }
    };

    const syncFramePrefs = frameEl => {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark';
      postToFrame(frameEl, {type: 'theme', dark});
      try {
        const saved = localStorage.getItem(SPEED_KEY);
        if (saved && Object.prototype.hasOwnProperty.call(VALID_SPEEDS, saved)) {
          postToFrame(frameEl, {type: 'speed', speed: saved});
        }
      } catch {}
    };

    window.addEventListener('message', ev => {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      const frames = document.querySelectorAll('iframe.viewer-frame');
      let matchedFrame = null;
      for (let i = 0; i < frames.length; i++) {
        if (ev.source === frames[i].contentWindow) {
          matchedFrame = frames[i];
          break;
        }
      }
      if (!matchedFrame) return;
      ${VIEWER_RANDBATS_REPLY_JS}
      if (
        data.type === 'speed' &&
        typeof data.speed === 'string' &&
        Object.prototype.hasOwnProperty.call(VALID_SPEEDS, data.speed)
      ) {
        try {
          localStorage.setItem(SPEED_KEY, data.speed);
        } catch {}
        return;
      }
      if (data.type === 'playback' && typeof data.turn === 'number') {
        document.querySelectorAll('.battle-detail[data-match-id]').forEach(slot => {
          const f = slot.querySelector('iframe.replay-viewer-frame');
          if (f && ev.source === f.contentWindow) {
            renderReplayAiPanel(slot, data.turn);
          }
        });
        return;
      }
      if (data.type !== 'ready') return;
      document.querySelectorAll('.battle-detail[data-match-id]').forEach(slot => {
        const f = slot.querySelector('iframe.replay-viewer-frame');
        if (f && ev.source === f.contentWindow) {
          slot._viewerReady = true;
          syncFramePrefs(f);
          if (Array.isArray(slot._pendingLines) && slot._pendingLines.length > 0) {
            postToFrame(f, {
              type: 'load',
              lines: slot._pendingLines,
              p1Lines: slot._pendingP1Lines,
              p2Lines: slot._pendingP2Lines,
              live: false,
              side: 'p1',
            });
          }
        }
      });
    });

    const loadRowReplay = async (slot, gameNum) => {
      if (!slot) return;
      const matchId = slot.getAttribute('data-match-id') || '';
      const p1Name = slot.getAttribute('data-p1-name') || 'P1';
      const p2Name = slot.getAttribute('data-p2-name') || 'P2';
      const p1Ver = slot.getAttribute('data-p1-version') || '';
      const p2Ver = slot.getAttribute('data-p2-version') || '';
      const isSingleGame = slot.getAttribute('data-single-game') === '1';
      const sameSeats = slot.getAttribute('data-same-seats') === '1';
      const totalGames = Math.max(1, Number(slot.getAttribute('data-total-games')) || 2);
      const logUrls = [];
      for (let i = 1; i <= totalGames; i++) {
        logUrls.push(slot.getAttribute('data-g' + i + '-log') || '');
      }
      const reqGame = Number(gameNum) || 1;
      const activeGame = (reqGame >= 1 && reqGame <= totalGames && logUrls[reqGame - 1])
        ? reqGame
        : Math.max(1, logUrls.findIndex(Boolean) + 1);
      const logUrl = logUrls[activeGame - 1] || '';
      if (!logUrl) return;

      let wrap = slot.querySelector('.battle-replay-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = 'battle-replay-wrap';
        wrap.innerHTML =
          '<div class="series-bar">' +
            '<span class="replay-bar-left"></span>' +
            '<span class="replay-bar-right"></span>' +
          '</div>' +
          '<div class="ai-panel replay-ai-panel hide"></div>' +
          '<div class="viewer-wrap">' +
            '<iframe class="viewer-frame replay-viewer-frame" src="/arena/viewer/" ' +
              'title="Pokémon Showdown replay viewer" ' +
              'sandbox="allow-scripts"></iframe>' +
          '</div>';
        wrap.addEventListener('click', ev => {
          const hit = ev.target && ev.target.closest
            ? ev.target.closest('[data-seek-turn]')
            : null;
          if (!hit) return;
          const turn = Number(hit.getAttribute('data-seek-turn'));
          if (!Number.isFinite(turn)) return;
          const f = slot.querySelector('iframe.replay-viewer-frame');
          if (f) postToFrame(f, {type: 'seek', turn});
          renderReplayAiPanel(slot, turn);
        });
        slot.appendChild(wrap);
      }
      const leftEl = slot.querySelector('.replay-bar-left');
      const rightEl = slot.querySelector('.replay-bar-right');
      const swappedSeats = !sameSeats && activeGame === 2;
      const seat1 = swappedSeats ? p2Name : p1Name;
      const seat2 = swappedSeats ? p1Name : p2Name;
      const seat1Ver = swappedSeats ? p2Ver : p1Ver;
      const seat2Ver = swappedSeats ? p1Ver : p2Ver;
      const fmtSeatName = (name, ver) =>
        esc(name) + (ver ? ' <code class="muted">' + esc(ver) + '</code>' : '');
      if (leftEl) {
        if (isSingleGame) {
          leftEl.innerHTML = '<strong>Replay</strong> · <code>' + esc(matchId) + '</code> ' +
            '<span class="muted">(<tt>P1</tt> ' + fmtSeatName(p1Name, p1Ver) +
            ' vs <tt>P2</tt> ' + fmtSeatName(p2Name, p2Ver) + ')</span>';
        } else {
          const swapTag = swappedSeats
            ? ' <span class="muted" title="Showdown seats and teams swapped for fairness">' +
              '&#8644;</span>'
            : '';
          leftEl.innerHTML = '<strong>Replay</strong> · <code>' + esc(matchId) +
            '</code> · <strong>Game ' + activeGame + ' / ' + totalGames + '</strong>' + swapTag +
            ' <span class="muted">(<tt>P1</tt> ' + fmtSeatName(seat1, seat1Ver) +
            ' vs <tt>P2</tt> ' + fmtSeatName(seat2, seat2Ver) + ')</span>';
        }
      }
      if (rightEl) {
        const pills = [];
        if (!isSingleGame) {
          for (let i = 0; i < totalGames; i++) {
            const u = logUrls[i];
            if (!u) continue;
            const gIdx = i + 1;
            pills.push(
              '<a href="' + esc(u) + '" data-replay-log="' + esc(u) +
              '" data-replay-match="' + esc(matchId) +
              '" data-replay-game="' + gIdx + '">' +
              '<svg class="inline-icon" viewBox="0 0 24 24" aria-hidden="true">' +
              '<path d="M7 5l12 7-12 7z"/></svg>Game ' + gIdx + '</a>'
            );
          }
        }
        rightEl.innerHTML = pills.join(' · ');
      }

      if (slot._loadedLogUrl === logUrl && Array.isArray(slot._pendingLines)) {
        return;
      }
      slot._loadedLogUrl = logUrl;
      try {
        const fetchUrl = logUrl + (logUrl.indexOf('?') >= 0 ? '&' : '?') + 'side=both';
        const res = await fetch(fetchUrl);
        if (!res.ok) return;
        const ct = String(res.headers.get('content-type') || '');
        let lines = [];
        let p1Lines = undefined;
        let p2Lines = undefined;
        if (ct.indexOf('application/json') >= 0) {
          const parsed = await res.json();
          lines = Array.isArray(parsed.lines) ? parsed.lines : [];
          p1Lines = Array.isArray(parsed.p1Lines) ? parsed.p1Lines : undefined;
          p2Lines = Array.isArray(parsed.p2Lines) ? parsed.p2Lines : undefined;
        } else {
          const text = await res.text();
          lines = text.split('\\n');
        }
        if (slot._loadedLogUrl !== logUrl) return;
        slot._pendingLines = lines;
        slot._pendingP1Lines = p1Lines;
        slot._pendingP2Lines = p2Lines;
        slot._aiSeat1 = seat1;
        slot._aiSeat2 = seat2;
        slot._aiSeat1Ver = seat1Ver || undefined;
        slot._aiSeat2Ver = seat2Ver || undefined;
        slot._aiTelemetry = extractAiTelemetryFromLines(lines);
        renderReplayAiPanel(slot, slot._aiTelemetry[0] ? slot._aiTelemetry[0].turn : 0);
        const f = slot.querySelector('iframe.replay-viewer-frame');
        if (slot._viewerReady && f) {
          postToFrame(f, {type: 'load', lines, p1Lines, p2Lines, live: false, side: 'p1'});
        }
      } catch {}
    };
  `;
}

function buildBattlesScript(
  initialLiveJson: string,
  agentLinksJson: string,
  ladderMetaJson: string
): string {
  return `
  (() => {
    const HP_PCT_KEY = 'pkmn-live-hp-percent';
    const toggle = document.getElementById('live-hp-pct');
    let show = false;
    try {
      show = localStorage.getItem(HP_PCT_KEY) === '1';
    } catch {}
    document.documentElement.classList.toggle('show-hp-pct', show);
    if (toggle) toggle.checked = show;
  })();
  document.addEventListener('DOMContentLoaded', () => {
    let state = ${initialLiveJson} || {};
    const agentLinks = ${agentLinksJson};
    const ladderMeta = ${ladderMetaJson};
    const livePanelWrap = document.getElementById('live-panel-wrap');
    const livePanel = document.getElementById('live-panel');
    const battleViewerWrap = document.getElementById('battle-viewer-wrap');
    const liveViewerFrame = document.getElementById('ps-viewer-frame');
    ${util.UPDATE_TABLE_PAGER_SCRIPT}
    const tbody = document.getElementById('battles-tbody');
    const pager = document.getElementById('battles-pager');
    const prevBtn = document.getElementById('battles-pager-prev');
    const nextBtn = document.getElementById('battles-pager-next');
    const radios = document.querySelectorAll('input[name="bformat"]');
    const pageSize = (state && state.pageSize) || ${util.TABLE_PAGE_SIZE};
    const historyEndpoint = (state && state.historyEndpoint) || '/api/battles.json';
    const checkedFmt = document.querySelector('input[name="bformat"]:checked');
    let currentFmt = checkedFmt ? checkedFmt.value : 'all';
    let currentPage = 1;
    let fetchSeq = 0;
    let liveViewerReady = false;
    let viewerPlaybackState = 'waiting';
    let viewerLoaded = false;
    const hasViewerLines = l => Boolean(
      l && l.viewer && Array.isArray(l.viewer.lines) && l.viewer.lines.length > 0
    );
    const sameLiveGame = (a, b) => Boolean(
      a && b && a.matchId === b.matchId && a.game === b.game
    );
    let shownLive = (state && !state.stale && hasViewerLines(state.live))
      ? {...state.live, ended: false, seekEnd: true}
      : undefined;
    let replayLocked = false;
    let deferredMatches = [];
    let sentLineCount = 0;
    let sentP1Count = 0;
    let sentP2Count = 0;
    let sentEnd = false;

    ${buildBattleDetailClientJs()}

    const ensureLiveViewer = () => {
      if (liveViewerFrame && !liveViewerFrame.getAttribute('src')) {
        liveViewerFrame.setAttribute('src', '/arena/viewer/');
      }
    };

    const loadShownIntoViewer = () => {
      if (!shownLive || !shownLive.viewer) return;
      if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
      ensureLiveViewer();
      const v = shownLive.viewer;
      const lines = Array.isArray(v.lines) ? v.lines : [];
      const p1Lines = v.p1 && Array.isArray(v.p1.lines) ? v.p1.lines : undefined;
      const p2Lines = v.p2 && Array.isArray(v.p2.lines) ? v.p2.lines : undefined;
      viewerPlaybackState = 'waiting';
      viewerLoaded = false;
      sentLineCount = lines.length;
      sentP1Count = p1Lines ? p1Lines.length : 0;
      sentP2Count = p2Lines ? p2Lines.length : 0;
      sentEnd = false;
      if (!liveViewerReady) return;
      postToFrame(liveViewerFrame, {
        type: 'load',
        lines,
        p1Lines,
        p2Lines,
        p1Pokemon: v.p1 ? v.p1.pokemon : undefined,
        p2Pokemon: v.p2 ? v.p2.pokemon : undefined,
        live: true,
        seekEnd: shownLive.seekEnd !== false,
        side: 'p1',
      });
      if (shownLive.ended) {
        postToFrame(liveViewerFrame, {type: 'end'});
        sentEnd = true;
      }
    };

    const appendShownToViewer = () => {
      if (!shownLive || !shownLive.viewer) return;
      if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
      ensureLiveViewer();
      const v = shownLive.viewer;
      const lines = Array.isArray(v.lines) ? v.lines : [];
      const p1Lines = v.p1 && Array.isArray(v.p1.lines) ? v.p1.lines : undefined;
      const p2Lines = v.p2 && Array.isArray(v.p2.lines) ? v.p2.lines : undefined;
      if (liveViewerReady && lines.length > sentLineCount) {
        postToFrame(liveViewerFrame, {
          type: 'append',
          lines: lines.slice(sentLineCount),
          p1Lines: p1Lines ? p1Lines.slice(sentP1Count) : undefined,
          p2Lines: p2Lines ? p2Lines.slice(sentP2Count) : undefined,
          p1Pokemon: v.p1 ? v.p1.pokemon : undefined,
          p2Pokemon: v.p2 ? v.p2.pokemon : undefined,
        });
      }
      sentLineCount = lines.length;
      sentP1Count = p1Lines ? p1Lines.length : 0;
      sentP2Count = p2Lines ? p2Lines.length : 0;
      if (shownLive.ended && liveViewerReady && !sentEnd) {
        postToFrame(liveViewerFrame, {type: 'end'});
        sentEnd = true;
      }
    };

    const endShownViewer = () => {
      if (!shownLive) return;
      shownLive.ended = true;
      if (liveViewerReady && !sentEnd) {
        postToFrame(liveViewerFrame, {type: 'end'});
        sentEnd = true;
      }
    };

    const clearLiveViewer = () => {
      const hadBattle = sentLineCount > 0 || Boolean(shownLive);
      shownLive = undefined;
      viewerPlaybackState = 'waiting';
      viewerLoaded = false;
      sentLineCount = 0;
      sentP1Count = 0;
      sentP2Count = 0;
      sentEnd = false;
      if (battleViewerWrap) battleViewerWrap.classList.add('hide');
      if (liveViewerReady && hadBattle) {
        postToFrame(liveViewerFrame, {type: 'load', lines: []});
      }
    };

    window.addEventListener('message', ev => {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (
        data.type === 'playback' &&
        liveViewerFrame &&
        ev.source === liveViewerFrame.contentWindow
      ) {
        const prevPlayback = viewerPlaybackState;
        viewerPlaybackState = data.state || 'waiting';
        if (shownLive && viewerPlaybackState !== 'waiting') {
          viewerLoaded = true;
        }
        if (viewerPlaybackState === 'finished') {
          flushDeferredMatches(Math.floor(Date.now() / 1000));
        }
        if (replayLocked && prevPlayback !== viewerPlaybackState) {
          renderLive(Math.floor(Date.now() / 1000));
        }
        return;
      }
      if (data.type !== 'ready') return;
      if (liveViewerFrame && ev.source === liveViewerFrame.contentWindow) {
        liveViewerReady = true;
        syncFramePrefs(liveViewerFrame);
        if (shownLive) {
          loadShownIntoViewer();
        }
      }
    });

    const renderTeamSpanHtml = (team, author, p1Name, p2Name, swapped) => {
      if (!team) return '';
      const knownTo = (team === 'P1' || team.startsWith('P1:'))
        ? 'P1'
        : (team === 'P2' || team.startsWith('P2:'))
          ? 'P2'
          : '';
      const hash = knownTo
        ? (team.length > 3 ? team.slice(3) : '')
        : team;
      if (!hash) {
        if (!knownTo) return '';
        const seatKnown = swapped ? (knownTo === 'P1' ? 'P2' : 'P1') : knownTo;
        const ownerName = knownTo === 'P1' ? p1Name : p2Name;
        const otherName = knownTo === 'P1' ? p2Name : p1Name;
        const teamTip = 'Known to ' + seatKnown + ' (' + ownerName + ') — drawn from ' +
          ownerName + "'s submitted seasonal pool (unknown to " + otherName + ')';
        return '<span title="' + esc(teamTip) + '">Team: ' + seatKnown + ' Known</span>';
      }
      let tip;
      if (knownTo === 'P1' || knownTo === 'P2') {
        const seatKnown = swapped ? (knownTo === 'P1' ? 'P2' : 'P1') : knownTo;
        const ownerName = knownTo === 'P1' ? p1Name : p2Name;
        const otherName = knownTo === 'P1' ? p2Name : p1Name;
        tip = 'Known to ' + seatKnown + ' (' + ownerName + ') — drawn from ' + ownerName +
          "'s submitted seasonal pool (unknown to " + otherName + ')';
      } else if (author) {
        tip = 'Submitted by ' + author + ' — unknown to both players (drawn from ' + author +
          "'s submitted seasonal pool)";
      } else {
        tip = 'Unknown to both players — drawn from a third-party competitor seasonal pool';
      }
      const authorPart = author ? esc(author) + ' ' : '';
      return '<span title="' + esc(tip) + '">Team: ' + authorPart +
        '<code>' + esc(hash) + '</code></span>';
    };

    const liveDisplaySeats = l => {
      if (l.game === 2) {
        const activeSlot = l.activeSlot === 'p1'
          ? 'p2'
          : l.activeSlot === 'p2'
            ? 'p1'
            : l.activeSlot;
        return {
          swapped: true,
          p1: l.p2,
          p2: l.p1,
          activeSlot,
          winHistory: swapWinHistory(l.winHistory),
        };
      }
      return {
        swapped: false,
        p1: l.p1,
        p2: l.p2,
        activeSlot: l.activeSlot,
        winHistory: l.winHistory,
      };
    };

    const ladderKeyFor = obj => {
      const lm = obj && (ladderMeta[obj.ladderId] || (obj.slot && ladderMeta[obj.slot]));
      return (lm && lm.key) || (obj && obj.slot) || '';
    };

    const renderGame1SideHtml = (key, slotMeta, side, won, p1Name, p2Name, ladderKey) => {
      const orbs = renderPokemonOrbsHtml(side.pokemon);
      const teamHtml = renderTeamSpanHtml(side.team, side.teamAuthor, p1Name, p2Name, false);
      const parenParts = [];
      if (side.initMillis !== undefined) {
        parenParts.push('<tt>' + Math.round(side.initMillis) + ' ms</tt> init');
      }
      if (side.teamPreviewMillis !== undefined) {
        parenParts.push('<tt>' + Math.round(side.teamPreviewMillis) + ' ms</tt> preview');
      }
      const parenHtml = parenParts.length > 0
        ? ' <span class="muted">(' + parenParts.join(' · ') + ')</span>'
        : '';
      return '<div class="live-g1-side">' +
        '<div class="live-g1-top">' +
        '<span><tt>' + key.toUpperCase() + '</tt> ' +
        renderAgent(slotMeta, won, ladderKey) + '</span>' +
        orbs +
        '</div>' +
        '<div class="live-g1-telemetry">' +
        '<span class="telemetry-group">' +
        '<span><tt>' + Math.round(side.meanTurnMillis) + ' ms/turn</tt>' + parenHtml + '</span>' +
        '<span>Bank: <tt>' + Math.round(side.bankSeconds) + 's</tt></span>' +
        '</span>' +
        '<span class="telemetry-group">' +
        '<span title="XNU ri_phys_footprint (14 GiB limit)">RAM: <tt>' +
        Math.round(side.ram).toLocaleString('en-US') + ' MiB</tt></span>' +
        ((typeof side.cpuCores === 'number' && side.cpuCores > 0)
          ? '<span title="Host-measured CPU utilization (effective cores)"><tt>' +
            side.cpuCores.toFixed(1) + '</tt> CPU</span>'
          : '') +
        ((typeof side.gpuPercent === 'number' && Math.round(side.gpuPercent) > 0)
          ? '<span title="Host-measured Metal GPU utilization"><tt>' +
            Math.round(side.gpuPercent) + '%</tt> GPU</span>'
          : '') +
        '</span>' +
        teamHtml +
        '</div></div>';
    };

    const renderGame1SummaryHtml = (l, matchLabels) => {
      const g1 = l.game1Summary;
      if (!g1) return '';
      const g1Outcome = g1.winnerSlot === 'p1' ? 'W' : g1.winnerSlot === 'p2' ? 'L' : 'T';
      const winnerHtml = formatGameWinnerHtml(g1Outcome, matchLabels.p1, matchLabels.p2);
      const end = g1.endReason ? formatEndReason(g1.endReason) : undefined;
      const endSuffix = (end && end.show) ? (' · ' + end.html) : '';
      const g1Key = ladderKeyFor(l);
      const p1Text = sideLabelText(matchLabels.p1);
      const p2Text = sideLabelText(matchLabels.p2);
      const sidesHtml = (g1.p1 && g1.p2)
        ? '<div class="live-g1-grid">' +
          renderGame1SideHtml(
            'p1', l.p1, g1.p1, g1.winnerSlot === 'p1', p1Text, p2Text, g1Key
          ) +
          renderGame1SideHtml(
            'p2', l.p2, g1.p2, g1.winnerSlot === 'p2', p1Text, p2Text, g1Key
          ) +
          '</div>'
        : '';
      return '<div class="live-g1" id="live-g1">' +
        '<div class="live-g1-head">' +
        '<span class="live-g1-label">Game 1</span>' +
        '<span>' + winnerHtml + ' · <tt>' + g1.turns + ' turns</tt>' + endSuffix + '</span>' +
        '</div>' +
        sidesHtml +
        '</div>';
    };

    const renderSlot = (key, slotData, live, activeSlot, matchLabels, swapped, nowSec) => {
      const isInit = live.phase === 'init';
      const isPreview = live.phase === 'preview';
      const isRunning = activeSlot === key;
      const otherKey = key === 'p1' ? 'p2' : 'p1';
      const fmtId = String(live.format || '').toLowerCase();
      const isVgcTimer = fmtId.includes('vgc') || fmtId.includes('bss');
      const maxTurnSec = isVgcTimer ? 55 : 150;
      const maxFirstTurnSec = isVgcTimer ? 90 : 150;
      const elapsed = isRunning ? Math.max(0, nowSec - live.turnStartedAt) : 0;
      const budget = isRunning
        ? Math.round(live.turnBudgetSeconds)
        : (isInit ? 60 : Math.min(
          Math.round(slotData.bankSeconds),
          isPreview ? maxFirstTurnSec : maxTurnSec
        ));
      const bank = isRunning && !isInit && !(isVgcTimer && isPreview)
        ? Math.max(0, Math.round(slotData.bankSeconds - elapsed))
        : Math.round(slotData.bankSeconds);
      const inc = Math.round(live.incrementSeconds);
      const ramPct = ((slotData.ram / 14336) * 100).toFixed(1);
      const badge = isRunning
        ? '<span class="state-running" id="state-' + key + '" title="' +
          (isInit
            ? 'Initializing (waiting for /ready within 60s grace)'
            : 'Currently executing (SIGCONT)') +
          '">&#9679; ' + (isInit ? 'INITIALIZING' : 'RUNNING') + '</span>'
        : '<span class="state-paused" id="state-' + key +
          '" title="Frozen by kernel SIGSTOP while ' + otherKey.toUpperCase() +
          ' computes">PAUSED</span>';
      const timerTitle = isVgcTimer
        ? '60s /ready init grace + Pokémon Showdown VGC Timer: 420s Your Time, 90s preview, ' +
          '55s/turn'
        : '60s /ready init grace + Pokémon Showdown RoomBattleTimer: 150s max bank, ' +
          '60s grace, +' + inc + 's/turn';
      const bankMeta = inc > 0 ? ' <span class="muted">(+' + inc + 's/turn)</span>' : '';
      const stepLabel = isInit ? 'Init' : 'Turn';
      const teamHtml = renderTeamSpanHtml(
        slotData.team,
        slotData.teamAuthor,
        sideLabelText(matchLabels.p1),
        sideLabelText(matchLabels.p2),
        swapped
      );
      const orbsHtml = renderPokemonOrbsHtml(slotData.pokemon);
      const showAi = Boolean((live.p1 && live.p1.info) || (live.p2 && live.p2.info));
      const aiTitle = live.coarseTelemetry
        ? ' title="Live telemetry is rounded and slightly jittered on private-team ladders; ' +
          'exact stats are recorded after the game"'
        : '';
      const aiHtml = showAi
        ? '<div class="slot-ai"' + aiTitle + '>' +
          renderAiStatsHtml(key, slotData.info, {integerWinPct: Boolean(live.coarseTelemetry)}) +
          '</div>'
        : '';
      return '<div class="slot-card ' + (isRunning ? 'running' : 'paused') +
        '" id="slot-' + key + '">' +
        '<div class="slot-top"><span><tt>' + key.toUpperCase() + '</tt> ' +
        renderAgent(slotData, true, ladderKeyFor(live)) + '</span>' +
        orbsHtml +
        badge + '</div>' +
        '<div class="slot-timers" title="' + esc(timerTitle) + '">' +
        '<span>' + stepLabel + ': <strong id="turn-' + key + '" class="' +
        (isRunning ? 'yes' : 'muted') + '">' +
        elapsed + 's</strong> <span class="muted">/ ' + budget + 's</span></span>' +
        '<span>Bank: <strong id="bank-' + key + '">' + bank + 's</strong>' +
        bankMeta + '</span></div>' +
        '<div class="slot-telemetry">' +
        '<span class="telemetry-group">' +
        '<span>Last: <tt>' + Math.round(slotData.lastTurnMillis) + ' ms</tt></span>' +
        '<span>Mean: <tt>' + Math.round(slotData.meanTurnMillis) + ' ms/turn</tt></span>' +
        '</span>' +
        '<span class="telemetry-group">' +
        '<span title="XNU ri_phys_footprint (14 GiB limit)">RAM: <tt>' +
        Math.round(slotData.ram).toLocaleString('en-US') + ' MiB</tt> (' + ramPct + '%)</span>' +
        ((typeof slotData.cpuCores === 'number' && slotData.cpuCores > 0)
          ? '<span title="Host-measured CPU utilization (effective cores)"><tt>' +
            slotData.cpuCores.toFixed(1) + '</tt> CPU</span>'
          : '') +
        ((typeof slotData.gpuPercent === 'number' && Math.round(slotData.gpuPercent) > 0)
          ? '<span title="Host-measured Metal GPU utilization"><tt>' +
            Math.round(slotData.gpuPercent) + '%</tt> GPU</span>'
          : '') +
        '</span>' +
        teamHtml +
        '</div>' + aiHtml + '</div>';
    };

    const formatLiveStepText = l => l.phase === 'init'
      ? ' · Initializing (<code>/ready</code>)'
      : (l.phase === 'preview' || l.turn === 0)
        ? ' · Team Preview'
        : ', Turn ' + l.turn;

    const formatLadderPrefix = l => {
      const lm = l && (ladderMeta[l.ladderId] || (l.slot && ladderMeta[l.slot]));
      return lm
        ? '<a href="' + esc(lm.href) + '" class="subtle"><tt><strong>' +
          esc(lm.name) + '</strong></tt></a> · '
        : '';
    };

    const renderIdleMessageHtml = () => {
      let idleBody;
      if (state && state.stale) {
        idleBody = 'No active heartbeat — Arena is offline or idle.';
      } else if (state && state.smokeTesting && state.smokeTesting.name) {
        const href = resolveAgentHref(state.smokeTesting.slug);
        const nameHtml = '<strong>' + esc(state.smokeTesting.name) + '</strong>';
        const agentHtml = href
          ? '<a href="' + esc(href) + '" class="subtle">' + nameHtml + '</a>'
          : nameHtml;
        idleBody = '<span class="yes">&#9679;</span> Testing a submission for ' +
          agentHtml + ' — ladder battles will resume shortly.';
      } else {
        idleBody = 'No battle currently running — Arena is idle.';
      }
      const tourSuffix = state && state.runningTournament
        ? ' · <a href="' + esc(state.runningTournament.href) + '" class="subtle">' +
          '<strong>&#9679; Watch ' + esc(state.runningTournament.name) + ' live</strong></a>'
        : '';
      return idleBody + tourSuffix;
    };

    const renderFocusLockedLive = () => {
      if (!livePanel || !shownLive) return;
      if (livePanelWrap) livePanelWrap.classList.add('replay-locked');
      const l = state && !state.stale ? state.live : undefined;
      let tickerInfoHtml;
      let btnLabel;
      if (l) {
        const sameMatch = l.matchId === shownLive.matchId;
        const liveLabels = sideDisplayLabels(l.p1, l.p2);
        const liveSeat1 = l.game === 2 ? liveLabels.p2 : liveLabels.p1;
        const liveSeat2 = l.game === 2 ? liveLabels.p1 : liveLabels.p2;
        const liveSwapTag = l.game === 2
          ? ' <span class="muted" title="Showdown seats and teams swapped for fairness">' +
            '&#8644;</span>'
          : '';
        tickerInfoHtml = '<span class="live-pill">&#9679; LIVE</span>' +
          '<span>' + formatLadderPrefix(l) +
          '<code>' + esc(l.matchId) + '</code> · <strong>Game ' + l.game + ' / 2</strong>' +
          liveSwapTag + formatLiveStepText(l) + ' <span class="muted">(<tt>P1</tt> ' +
          renderSideLabelHtml(liveSeat1, false) + ' vs <tt>P2</tt> ' +
          renderSideLabelHtml(liveSeat2, false) + ')</span></span>';
        btnLabel = hasViewerLines(l)
          ? (sameMatch ? 'Jump to live (Game ' + l.game + ') →' : 'Jump to live →')
          : 'Return to live →';
      } else {
        tickerInfoHtml = '<span class="muted">' + renderIdleMessageHtml() + '</span>';
        btnLabel = 'Return to live →';
      }
      const shownLabels = sideDisplayLabels(shownLive.p1, shownLive.p2);
      const seat1 = shownLive.game === 2 ? shownLabels.p2 : shownLabels.p1;
      const seat2 = shownLive.game === 2 ? shownLabels.p1 : shownLabels.p2;
      const shownSwapTag = shownLive.game === 2
        ? ' <span class="muted" title="Showdown seats and teams swapped for fairness">' +
          '&#8644;</span>'
        : '';
      const replayLabel = viewerPlaybackState === 'finished' ? 'Replay finished' : 'Replay';
      const replayHeadHtml = '<span><strong>' + replayLabel + '</strong> · ' +
        formatLadderPrefix(shownLive) +
        '<code>' + esc(shownLive.matchId) + '</code> · <strong>Game ' + shownLive.game +
        ' / 2</strong>' + shownSwapTag + ' <span class="muted">(<tt>P1</tt> ' +
        renderSideLabelHtml(seat1, false) + ' vs <tt>P2</tt> ' +
        renderSideLabelHtml(seat2, false) + ')</span></span>';
      const existingInfo = livePanel.querySelector('.live-ticker-info');
      const existingBtn = livePanel.querySelector('#live-return-btn');
      const existingHead = livePanel.querySelector('.live-replay-head');
      if (existingInfo && existingBtn && existingHead) {
        if (existingInfo.innerHTML !== tickerInfoHtml) {
          existingInfo.innerHTML = tickerInfoHtml;
        }
        if (existingBtn.textContent !== btnLabel) {
          existingBtn.textContent = btnLabel;
        }
        if (existingHead.innerHTML !== replayHeadHtml) {
          existingHead.innerHTML = replayHeadHtml;
        }
      } else {
        livePanel.innerHTML =
          '<div class="live-ticker">' +
            '<div class="live-ticker-info">' + tickerInfoHtml + '</div>' +
            '<button type="button" class="live-ticker-btn" id="live-return-btn">' +
              esc(btnLabel) +
            '</button>' +
          '</div>' +
          '<div class="live-replay-head">' + replayHeadHtml + '</div>';
      }
      if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
    };

    const returnToLive = (forceSeekEnd = false) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const prevMatchId = shownLive ? shownLive.matchId : undefined;
      replayLocked = false;
      if (state && !state.stale && hasViewerLines(state.live)) {
        const sameMatch = Boolean(prevMatchId && state.live.matchId === prevMatchId);
        shownLive = {...state.live, ended: false, seekEnd: forceSeekEnd || !sameMatch};
        loadShownIntoViewer();
      } else {
        clearLiveViewer();
      }
      flushDeferredMatches(nowSec);
      renderLive(nowSec);
    };

    const needsReturnToLive = () => {
      if (replayLocked) return true;
      if (!shownLive) return false;
      const liveMatch = state && !state.stale ? state.live : undefined;
      return !hasViewerLines(liveMatch) || !sameLiveGame(shownLive, liveMatch);
    };

    const catchUpAfterBackground = () => {
      if (needsReturnToLive()) {
        returnToLive(true);
        return;
      }
      if (!shownLive) return;
      shownLive.seekEnd = true;
      if (liveViewerReady) {
        postToFrame(liveViewerFrame, {type: 'seekEnd'});
      }
    };

    if (livePanel) {
      livePanel.addEventListener('click', e => {
        if (e.target && e.target.closest && e.target.closest('#live-return-btn')) {
          returnToLive();
        }
      });
    }

    const lockShownReplay = () => {
      endShownViewer();
      replayLocked = true;
      renderFocusLockedLive();
    };

    ${matchmaking.PICK_REASON_CLIENT_FN}

    const renderLive = nowSec => {
      if (!livePanel) return;
      if (!state || !state.live || state.stale) {
        if (!(state && state.stale) && shownLive && (replayLocked || viewerLoaded)) {
          lockShownReplay();
          return;
        }
        replayLocked = false;
        clearLiveViewer();
        if (livePanelWrap) livePanelWrap.classList.remove('replay-locked');
        livePanel.innerHTML = '<div class="live-idle muted">' +
          renderIdleMessageHtml() + '</div>';
        flushDeferredMatches(nowSec);
        return;
      }

      const l = state.live;
      if (replayLocked && shownLive) {
        lockShownReplay();
        return;
      }

      if (hasViewerLines(l)) {
        if (!shownLive) {
          shownLive = {...l, ended: false, seekEnd: true};
          loadShownIntoViewer();
        } else if (sameLiveGame(shownLive, l)) {
          const prevLen = shownLive.viewer && Array.isArray(shownLive.viewer.lines)
            ? shownLive.viewer.lines.length
            : 0;
          shownLive = {...l, ended: false, seekEnd: shownLive.seekEnd};
          if (l.viewer.lines.length < prevLen) {
            loadShownIntoViewer();
          } else {
            appendShownToViewer();
          }
        } else if (viewerLoaded) {
          lockShownReplay();
          return;
        } else {
          shownLive = {...l, ended: false, seekEnd: true};
          loadShownIntoViewer();
        }
      } else if (shownLive && viewerLoaded) {
        lockShownReplay();
        return;
      } else {
        clearLiveViewer();
        flushDeferredMatches(nowSec);
      }

      if (livePanelWrap) livePanelWrap.classList.remove('replay-locked');
      const hbAge = Math.max(0, nowSec - state.updatedAt);
      const elapsedHtml = (typeof l.startedAt === 'number' && l.startedAt > 0)
        ? '<span title="Started ' + esc(localTimestamp(l.startedAt)) +
          '">Elapsed <tt id="live-elapsed">' +
          formatElapsed(Math.max(0, nowSec - l.startedAt)) + '</tt></span> · '
        : '';
      const seats = liveDisplaySeats(l);
      const matchLabels = sideDisplayLabels(l.p1, l.p2);
      const seatLabels = seats.swapped
        ? {p1: matchLabels.p2, p2: matchLabels.p1}
        : matchLabels;
      const swapTag = seats.swapped
        ? ' <span class="muted" title="Showdown seats and teams swapped for fairness">' +
          '&#8644;</span>'
        : '';
      const prevAiPanel = livePanel.querySelector('.ai-panel');
      const liveAiMetric = prevAiPanel ? prevAiPanel.dataset.aiMetric : undefined;
      const liveAiHtml = renderAiPanelHtml(
        seatLabels.p1.name,
        seatLabels.p2.name,
        seats.p1.info,
        seats.p2.info,
        seats.winHistory,
        {
          showStrip: false,
          activeTurn: l.turn,
          integerWinPct: Boolean(l.coarseTelemetry),
          metric: liveAiMetric,
          p1Version: seatLabels.p1.version,
          p2Version: seatLabels.p2.version,
        }
      );
      const liveAiAttr = liveAiMetric ? ' data-ai-metric="' + esc(liveAiMetric) + '"' : '';
      const livePanelAiHtml = liveAiHtml
        ? '<div class="ai-panel"' + liveAiAttr + '>' + liveAiHtml + '</div>'
        : '';
      livePanel.innerHTML = '<div class="live-header"><span>' + formatLadderPrefix(l) +
        '<code>' + esc(l.matchId) +
        '</code> · <strong>Game ' + l.game +
        ' / 2</strong>' + swapTag + formatLiveStepText(l) + '</span>' +
        '<span class="muted">' + elapsedHtml + 'Heartbeat <tt>#' + l.heartbeatSeq +
        '</tt> (<tt id="hb-age">' + hbAge + 's</tt> ago)</span></div>' +
        renderGame1SummaryHtml(l, matchLabels) +
        '<div class="slots-grid">' +
        renderSlot('p1', seats.p1, l, seats.activeSlot, matchLabels, seats.swapped, nowSec) +
        renderSlot('p2', seats.p2, l, seats.activeSlot, matchLabels, seats.swapped, nowSec) +
        '</div>' + livePanelAiHtml + renderPickReasonHtml(l.pick);
    };

    const renderMatchPair = (m, nowSec, expanded) => {
      const r = resultParts(m.category);
      const [g1, g2] = m.games;
      const b1 = Math.round(Math.min(g1.p1.bankSeconds, g2.p1.bankSeconds));
      const b2 = Math.round(Math.min(g1.p2.bankSeconds, g2.p2.bankSeconds));
      const reasons = (isFaultReason(g1.endReason) || isFaultReason(g2.endReason))
        ? ' · End: ' + g1.endReason + '/' + g2.endReason
        : '';
      const cpuSuffix = (typeof m.p1.cpuCores === 'number' && typeof m.p2.cpuCores === 'number')
        ? ' · ' + m.p1.cpuCores.toFixed(1) + '/' + m.p2.cpuCores.toFixed(1) + ' CPU'
        : '';
      const hasGpu =
        (typeof m.p1.gpuPercent === 'number' && Math.round(m.p1.gpuPercent) > 0) ||
        (typeof m.p2.gpuPercent === 'number' && Math.round(m.p2.gpuPercent) > 0);
      const gpuSuffix = hasGpu
        ? ' · ' + Math.round(m.p1.gpuPercent || 0) + '%/' +
          Math.round(m.p2.gpuPercent || 0) + '% GPU'
        : '';
      const tip = m.category + ' · ' + Math.round(m.p1.meanTurnMillis) + 'ms/' +
        Math.round(m.p2.meanTurnMillis) + 'ms · Bank ' + b1 + 's/' + b2 + 's · RAM ' +
        Math.round(m.p1.peakRam).toLocaleString('en-US') + 'M/' +
        Math.round(m.p2.peakRam).toLocaleString('en-US') + 'M' + cpuSuffix + gpuSuffix + reasons;

      const tr = document.createElement('tr');
      tr.id = m.id;
      tr.className = 'battle-row' + (expanded ? ' expanded' : '');
      tr.dataset.fmt = m.slot;
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      const matchKey = ladderKeyFor(m);
      tr.innerHTML = '<td><span class="battle-toggle" aria-hidden="true">&#9656;</span><code>' +
        esc(m.id) + '</code></td>' +
        '<td>' + renderAgent(m.p1, r.p1Win, matchKey) + formatEloDeltaHtml(m.p1) + '</td>' +
        '<td>' + renderAgent(m.p2, r.p2Win, matchKey) + formatEloDeltaHtml(m.p2) + '</td>' +
        '<td class="center" title="' + esc(tip) + '">' + r.html + '</td>' +
        '<td class="num muted" title="' + esc(localTimestamp(m.completedAt)) +
        '" data-ts="' + m.completedAt + '">' +
        relTime(nowSec, m.completedAt) + '</td>';

      const detailTr = document.createElement('tr');
      detailTr.className = 'battle-detail-row' + (expanded ? '' : ' hide');
      detailTr.dataset.detailFor = m.id;
      detailTr.innerHTML = '<td colspan="5">' + renderMatchDetailHtml(m) + '</td>';
      if (expanded) {
        const slot = detailTr.querySelector('.battle-detail[data-match-id]');
        if (slot) void loadRowReplay(slot, 1);
      }

      return [tr, detailTr];
    };

    const toggleRow = (row, forceOpen) => {
      const detail = row.nextElementSibling;
      if (!detail || !detail.classList.contains('battle-detail-row')) return;
      const open = forceOpen !== undefined ? forceOpen : detail.classList.contains('hide');
      detail.classList.toggle('hide', !open);
      row.classList.toggle('expanded', open);
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        const slot = detail.querySelector('.battle-detail[data-match-id]');
        if (slot && !slot._loadedLogUrl) {
          void loadRowReplay(slot, 1);
        }
      }
    };

    if (tbody) {
      tbody.addEventListener('click', e => {
        const replayLink = e.target.closest('a[data-replay-log]');
        if (replayLink) {
          const detailRow = replayLink.closest('tr.battle-detail-row');
          const slot = detailRow
            ? detailRow.querySelector('.battle-detail[data-match-id]')
            : undefined;
          if (slot) {
            e.preventDefault();
            const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
            void loadRowReplay(slot, gNum);
            return;
          }
        }
        if (e.target.closest('a')) return;
        const row = e.target.closest('tr.battle-row');
        if (row) toggleRow(row);
      });
      tbody.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('tr.battle-row');
        if (row && e.target === row) {
          e.preventDefault();
          toggleRow(row);
        }
      });
    }

    const updatePager = (page, total) => {
      updateTablePager(pager, page, total, pageSize);
    };

    const trimHistoryRows = () => {
      if (!tbody) return;
      const summaryRows = tbody.querySelectorAll('tr.battle-row');
      for (let i = summaryRows.length - 1; i >= pageSize; i--) {
        const row = summaryRows[i];
        if (row.classList.contains('expanded')) continue;
        const detail = row.nextElementSibling;
        if (detail && detail.classList.contains('battle-detail-row')) detail.remove();
        row.remove();
      }
    };

    const refreshTimestamps = nowSec => {
      if (!tbody) return;
      tbody.querySelectorAll('td[data-ts]').forEach(td => {
        const ts = Number(td.getAttribute('data-ts'));
        if (Number.isFinite(ts)) td.textContent = relTime(nowSec, ts);
      });
    };

    const shouldDeferMatch = m => Boolean(
      m &&
      m.id &&
      shownLive &&
      shownLive.matchId === m.id &&
      viewerPlaybackState !== 'finished'
    );

    const deferredCountFor = fmt => deferredMatches.filter(
      m => fmt === 'all' || m.slot === fmt
    ).length;

    const refreshCurrentPagerCount = () => {
      if (!state) return;
      const counts = state.countsBySlot;
      const hidden = deferredCountFor(currentFmt);
      if (currentFmt === 'all') {
        const total = (counts && counts.all !== undefined)
          ? counts.all
          : (state.totalMatches || (state.recentMatches ? state.recentMatches.length : 0));
        updatePager(currentPage, Math.max(0, total - hidden));
      } else if (counts && counts[currentFmt] !== undefined) {
        updatePager(currentPage, Math.max(0, counts[currentFmt] - hidden));
      }
    };

    const prependMatchIfVisible = (m, nowSec) => {
      if (!m || !m.id) return;
      if (shouldDeferMatch(m)) {
        if (!deferredMatches.some(existing => existing.id === m.id)) {
          deferredMatches.push(m);
        }
        if (Array.isArray(state.recentMatches)) {
          state.recentMatches = state.recentMatches.filter(existing => existing.id !== m.id);
        }
        return;
      }
      if (!Array.isArray(state.recentMatches)) state.recentMatches = [];
      if (!state.recentMatches.some(existing => existing.id === m.id)) {
        const idx = state.recentMatches.findIndex(
          existing => (existing.completedAt || 0) <= (m.completedAt || 0)
        );
        if (idx === -1) state.recentMatches.push(m);
        else state.recentMatches.splice(idx, 0, m);
        if (state.recentMatches.length > pageSize) {
          state.recentMatches.length = pageSize;
        }
      }
      if (
        tbody &&
        currentPage === 1 &&
        (currentFmt === 'all' || m.slot === currentFmt) &&
        !document.getElementById(m.id)
      ) {
        const emptyRow = tbody.querySelector('.empty-row');
        if (emptyRow) emptyRow.remove();
        const existingRows = Array.from(tbody.querySelectorAll('tr.battle-row'));
        const mTs = m.completedAt || 0;
        let beforeRow;
        let newerCount = 0;
        for (const row of existingRows) {
          const td = row.querySelector('td[data-ts]');
          const rowTs = td ? Number(td.getAttribute('data-ts')) : 0;
          if (rowTs <= mTs) {
            beforeRow = row;
            break;
          }
          newerCount++;
        }
        if (newerCount < pageSize) {
          const pair = renderMatchPair(m, nowSec, false);
          if (beforeRow) {
            tbody.insertBefore(pair[1], beforeRow);
            tbody.insertBefore(pair[0], pair[1]);
          } else {
            tbody.appendChild(pair[0]);
            tbody.appendChild(pair[1]);
          }
          trimHistoryRows();
        }
      }
    };

    const flushDeferredMatches = nowSec => {
      if (deferredMatches.length === 0) return;
      const pending = deferredMatches;
      deferredMatches = [];
      for (const m of pending) {
        prependMatchIfVisible(m, nowSec);
      }
      refreshCurrentPagerCount();
      refreshTimestamps(nowSec);
    };

    const renderHistoryList = (matches, nowSec) => {
      if (!tbody) return;
      const expandedIds = new Set();
      tbody.querySelectorAll('tr.battle-row.expanded').forEach(r => {
        if (r.id) expandedIds.add(r.id);
      });
      if (!matches || matches.length === 0) {
        tbody.innerHTML = '<tr class="empty-row"><td colspan="5" class="center muted">' +
          'No completed battles yet.</td></tr>';
        return;
      }
      const frag = document.createDocumentFragment();
      for (const m of matches) {
        const pair = renderMatchPair(m, nowSec, expandedIds.has(m.id));
        frag.appendChild(pair[0]);
        frag.appendChild(pair[1]);
      }
      tbody.innerHTML = '';
      tbody.appendChild(frag);
    };

    const loadHistoryPage = async (fmt, page, scrollHistory) => {
      currentFmt = fmt;
      currentPage = page;
      const seq = ++fetchSeq;
      const nowSec = Math.floor(Date.now() / 1000);

      if (fmt === 'all' && page === 1 && state && Array.isArray(state.recentMatches)) {
        renderHistoryList(state.recentMatches, nowSec);
        refreshCurrentPagerCount();
        if (scrollHistory) {
          const hist = document.getElementById('history');
          if (hist) hist.scrollIntoView();
        }
        return;
      }

      try {
        const qs = '?slot=' + encodeURIComponent(fmt) + '&page=' + page + '&limit=' + pageSize;
        const res = await fetch(historyEndpoint + qs, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) throw new Error('status ' + res.status);
        const data = await res.json();
        if (seq !== fetchSeq) return;
        if (state && data.countsBySlot) state.countsBySlot = data.countsBySlot;
        const fetched = Array.isArray(data.matches) ? data.matches : [];
        const visible = [];
        for (const m of fetched) {
          if (shouldDeferMatch(m)) {
            if (!deferredMatches.some(existing => existing.id === m.id)) {
              deferredMatches.push(m);
            }
            continue;
          }
          visible.push(m);
        }
        renderHistoryList(visible, Math.floor(Date.now() / 1000));
        updatePager(
          data.page || page,
          Math.max(0, (data.total || 0) - deferredCountFor(fmt))
        );
        if (scrollHistory) {
          const hist = document.getElementById('history');
          if (hist) hist.scrollIntoView();
        }
      } catch {
        if (seq !== fetchSeq) return;
        if (page === 1 && state && Array.isArray(state.recentMatches)) {
          const filtered = fmt === 'all'
            ? state.recentMatches
            : state.recentMatches.filter(m => m.slot === fmt);
          renderHistoryList(filtered, nowSec);
          const fallbackTotal = (state.countsBySlot && state.countsBySlot[fmt] !== undefined)
            ? Math.max(0, state.countsBySlot[fmt] - deferredCountFor(fmt))
            : filtered.length;
          updatePager(1, fallbackTotal);
          if (scrollHistory) {
            const hist = document.getElementById('history');
            if (hist) hist.scrollIntoView();
          }
        }
      }
    };

    const syncSlotUrl = fmt => {
      if (!history.replaceState) return;
      const url = new URL(location.href);
      if (fmt && fmt !== 'all') url.searchParams.set('slot', fmt);
      else url.searchParams.delete('slot');
      let hash = url.hash;
      if (hash && hash.length > 1) {
        try {
          const hashId = decodeURIComponent(hash.slice(1));
          const hashRadio = document.getElementById('bf-' + hashId);
          if (hashRadio && hashRadio.tagName === 'INPUT' && hashRadio.name === 'bformat') {
            hash = '#history';
          }
        } catch {}
      }
      history.replaceState(null, '', url.pathname + url.search + hash);
    };

    radios.forEach(r => r.addEventListener('change', () => {
      syncSlotUrl(r.value);
      loadHistoryPage(r.value, 1, false);
    }));

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (currentPage > 1) loadHistoryPage(currentFmt, currentPage - 1, true);
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        loadHistoryPage(currentFmt, currentPage + 1, true);
      });
    }

    const checkHash = async () => {
      if (!location.hash) return;
      let id;
      try {
        id = decodeURIComponent(location.hash.slice(1));
      } catch {
        return;
      }
      if (!id || id === 'live' || id === 'history') return;
      const fmtRadio = document.getElementById('bf-' + id);
      if (fmtRadio && fmtRadio.tagName === 'INPUT' && fmtRadio.name === 'bformat') {
        const alreadyActive =
          fmtRadio.checked && currentFmt === fmtRadio.value && currentPage === 1;
        fmtRadio.checked = true;
        currentFmt = fmtRadio.value;
        const hist = document.getElementById('history');
        if (hist) hist.scrollIntoView();
        if (!alreadyActive) loadHistoryPage(currentFmt, 1, false);
        return;
      }
      const el = document.getElementById(id);
      if (el && el.tagName === 'TR') {
        el.classList.remove('hide');
        toggleRow(el, true);
        el.scrollIntoView();
        return;
      }
      try {
        const res = await fetch(historyEndpoint + '?id=' + encodeURIComponent(id), {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!data || !data.match || !tbody) return;
        const existing = document.getElementById(data.match.id);
        if (existing && existing.tagName === 'TR') {
          toggleRow(existing, true);
          existing.scrollIntoView();
          return;
        }
        const emptyRow = tbody.querySelector('.empty-row');
        if (emptyRow) emptyRow.remove();
        const pair = renderMatchPair(data.match, Math.floor(Date.now() / 1000), true);
        tbody.insertBefore(pair[1], tbody.firstChild);
        tbody.insertBefore(pair[0], pair[1]);
        pair[0].scrollIntoView();
      } catch {}
    };
    window.addEventListener('hashchange', checkHash);
    checkHash();
    refreshTimestamps(Math.floor(Date.now() / 1000));

    let tickCount = 0;
    setInterval(() => {
      tickCount++;
      const nowSec = Math.floor(Date.now() / 1000);
      const hbEl = document.getElementById('hb-age');
      if (hbEl && state) {
        hbEl.textContent = Math.max(0, nowSec - state.updatedAt) + 's';
      }
      const elEl = document.getElementById('live-elapsed');
      if (
        elEl && !replayLocked && state && state.live && !state.stale &&
        typeof state.live.startedAt === 'number' && state.live.startedAt > 0
      ) {
        elEl.textContent = formatElapsed(Math.max(0, nowSec - state.live.startedAt));
      }
      if (!replayLocked && state && state.live && !state.stale && state.live.activeSlot) {
        const seats = liveDisplaySeats(state.live);
        const key = seats.activeSlot;
        const slot = key ? seats[key] : undefined;
        if (slot) {
          const dt = Math.max(0, nowSec - state.live.turnStartedAt);
          const turnEl = document.getElementById('turn-' + key);
          const bankEl = document.getElementById('bank-' + key);
          const fmtId = String(state.live.format || '').toLowerCase();
          const isVgcPreview =
            state.live.phase === 'preview' &&
            (fmtId.includes('vgc') || fmtId.includes('bss'));
          if (turnEl) turnEl.textContent = dt + 's';
          if (bankEl && state.live.phase !== 'init' && !isVgcPreview) {
            bankEl.textContent = Math.max(0, Math.round(slot.bankSeconds - dt)) + 's';
          }
        }
      }
      if (tickCount % 15 === 0) {
        refreshTimestamps(nowSec);
      }
    }, 1000);

    const restartBannerText = ${safeInlineJson(build.ARENA_RESTART_BANNER_TEXT)};
    const syncRestartBanner = () => {
      const show = Boolean(
        state && state.restarting && !state.stale &&
        !(state.runningTournament && state.runningTournament.id)
      );
      const existing = document.getElementById('topbar');
      if (show) {
        if (!existing) {
          const hdr = document.querySelector('header');
          if (hdr) {
            const bar = document.createElement('div');
            bar.id = 'topbar';
            bar.className = 'restarting';
            bar.textContent = restartBannerText;
            hdr.insertBefore(bar, hdr.firstChild);
          }
        }
      } else if (existing && existing.classList.contains('restarting')) {
        existing.remove();
      }
    };

    const liveKey = doc => {
      const tourId = (doc && doc.runningTournament && doc.runningTournament.id) || '';
      if (doc && doc.live && !doc.stale) {
        return doc.live.matchId + ':' + doc.live.heartbeatSeq + ':' + doc.stale + ':' + tourId;
      }
      const smokeKey = (
        doc && doc.smokeTesting && (doc.smokeTesting.slug || doc.smokeTesting.name)
      ) || '';
      return 'idle:' + Boolean(doc && doc.stale) + ':' + smokeKey + ':' + tourId;
    };

    let es;
    let pollLive;
    let catchUpNextSnapshot = false;
    let lastForegroundAt = 0;

    const applySnapshot = next => {
      if (!next) return;
      const shouldCatchUp = catchUpNextSnapshot;
      catchUpNextSnapshot = false;
      const nowSec = Math.floor(Date.now() / 1000);
      const prevKey = liveKey(state);
      const nextKey = liveKey(next);
      state = next;
      syncRestartBanner();
      if (shouldCatchUp && needsReturnToLive()) {
        returnToLive(true);
      } else {
        if (prevKey !== nextKey) {
          renderLive(nowSec);
        }
        if (shouldCatchUp) {
          catchUpAfterBackground();
        }
      }
      if (Array.isArray(next.recentMatches) && next.recentMatches.length > 0) {
        for (let i = next.recentMatches.length - 1; i >= 0; i--) {
          prependMatchIfVisible(next.recentMatches[i], nowSec);
        }
      }
      refreshCurrentPagerCount();
      refreshTimestamps(nowSec);
    };

    if (typeof EventSource !== 'undefined') {
      es = new EventSource('/api/battles/stream');
      es.addEventListener('error', () => {
        if (document.hidden || Date.now() - lastForegroundAt < 10000) {
          catchUpNextSnapshot = true;
        }
      });
      es.addEventListener('snapshot', ev => {
        try {
          applySnapshot(JSON.parse(ev.data));
        } catch {}
      });
      es.addEventListener('live', ev => {
        try {
          const data = JSON.parse(ev.data);
          const nowSec = Math.floor(Date.now() / 1000);
          state.updatedAt = data.updatedAt || nowSec;
          state.stale = Boolean(data.stale);
          state.restarting = !state.stale && Boolean(data.restarting);
          state.smokeTesting = state.stale ? undefined : data.smokeTesting;
          state.live = state.stale ? undefined : data.live;
          state.runningTournament = data.runningTournament;
          syncRestartBanner();
          renderLive(nowSec);
        } catch {}
      });
      es.addEventListener('match', ev => {
        try {
          const data = JSON.parse(ev.data);
          const nowSec = Math.floor(Date.now() / 1000);
          state.updatedAt = data.updatedAt || nowSec;
          state.stale = Boolean(data.stale);
          state.restarting = !state.stale && Boolean(data.restarting);
          state.smokeTesting = state.stale ? undefined : data.smokeTesting;
          state.live = state.stale ? undefined : data.live;
          state.runningTournament = data.runningTournament;
          if (data.totalMatches !== undefined) state.totalMatches = data.totalMatches;
          if (data.countsBySlot) state.countsBySlot = data.countsBySlot;
          syncRestartBanner();
          renderLive(nowSec);
          if (data.match) {
            prependMatchIfVisible(data.match, nowSec);
          }
          refreshCurrentPagerCount();
          refreshTimestamps(nowSec);
        } catch {}
      });
    } else {
      pollLive = async () => {
        try {
          const res = await fetch('/api/live.json', {
            cache: 'no-cache',
            headers: {Accept: 'application/json'},
          });
          if (!res.ok) return;
          applySnapshot(await res.json());
        } catch {}
      };
      pollLive();
      setInterval(pollLive, 3000);
    }

    const onReturnFromBackground = () => {
      lastForegroundAt = Date.now();
      if (es && es.readyState !== EventSource.OPEN) {
        catchUpNextSnapshot = true;
      } else if (pollLive) {
        catchUpNextSnapshot = true;
        void pollLive();
      } else {
        catchUpAfterBackground();
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) onReturnFromBackground();
    });
    window.addEventListener('pageshow', ev => {
      if (ev.persisted) onReturnFromBackground();
    });
  });
`;
}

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
  settlingEta: ratings.LadderSettlingEta;
}

export interface LadderDocument extends StandingsLadder {
  pairings: LadderPairingSummary[];
  snapshots: LadderSnapshotPoint[];
  stats?: stats.LadderData;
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

// Escapes `<` as `\u003c` so inline `<script>` JSON payloads can never break out via `</script>`.
export function safeInlineJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  return JSON.stringify(value).replace(/</g, '\\u003c');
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

function renderAgentLink(
  name: string,
  href: string | undefined,
  bold: boolean
): util.Child {
  const inner = bold ? <strong>{name}</strong> : name;
  if (!href) return inner;
  return <a href={href} className='subtle'>{inner}</a>;
}

export function formatAgentLink(
  name: string,
  href: string | undefined,
  bold: boolean
): string {
  return String(<>{renderAgentLink(name, href, bold)}</>);
}

export function formatRelativeTime(nowSec: number, completedAt: number): string {
  const diff = Math.max(0, nowSec - completedAt);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function formatShortDay(dayUtc: string): string {
  const parts = dayUtc.split('-');
  if (parts.length !== 3) return dayUtc;
  const monthIdx = Number(parts[1]) - 1;
  const dayNum = Number(parts[2]);
  const m = MONTHS[monthIdx];
  if (!m || !Number.isFinite(dayNum)) return dayUtc;
  return `${m} ${dayNum}`;
}

function computeStreakLabel(entry: db.LeaderboardEntryView): {
  text: string;
  node: util.Child;
} {
  if (entry.currentWinStreak >= 3) {
    const s = `W${entry.currentWinStreak}`;
    return {text: s, node: <span className='yes'>{s}</span>};
  }
  if (entry.currentWinStreak >= 1) {
    const s = `W${entry.currentWinStreak}`;
    return {text: s, node: s};
  }
  if (entry.currentLossStreak >= 3) {
    const s = `L${entry.currentLossStreak}`;
    return {text: s, node: <span className='no'>{s}</span>};
  }
  if (entry.currentLossStreak >= 1) {
    const s = `L${entry.currentLossStreak}`;
    return {text: s, node: s};
  }
  if (entry.matches > 0) {
    return {text: 'T1', node: 'T1'};
  }
  return {text: '—', node: <span className='muted'>—</span>};
}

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

function estimateHistoryLabelWidth(text: string, bold: boolean): number {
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

  const pointOpacity = (p: ConfidenceBandPoint): number => {
    if (!p.provisional || p.se <= RANKED_MAX_SE) return opacity;
    const ratio = RANKED_MAX_SE / p.se;
    return opacity * ratio * ratio;
  };

  const x0 = points[0].x;
  const x1 = points[points.length - 1].x;
  const opacities = points.map(pointOpacity);
  const allEqual = opacities.every(op => Math.abs(op - opacities[0]) < 1e-4);
  if (allEqual || x1 <= x0) {
    const fillOpacity = String(Math.round(opacities[0] * 10000) / 10000);
    return {
      polygon: <polygon points={polyPts} fill={color} fill-opacity={fillOpacity} />,
    };
  }

  // Scale provisional band opacity by `(RANKED_MAX_SE / se)^2` (precision normalized to the ranked
  // threshold) while holding ranked segments at constant full `opacity`. Visual ink then scales as
  // `height * opacity ~ SE * (1 / SE^2) = 1 / SE`, dissolving noisy 1-2 match stubs while keeping
  // the plotted 95% CI bounds exact.
  const span = x1 - x0;
  const stops = points.map((p, idx) => {
    const offset = `${Math.round(((p.x - x0) / span) * 10000) / 100}%`;
    const stopOpacity = String(Math.round(opacities[idx] * 10000) / 10000);
    return <stop offset={offset} stop-color={color} stop-opacity={stopOpacity} />;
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

function renderHistorySection(
  ladder: db.LadderRow,
  selected: readonly arena.ClassifiedLadderEntry[],
  snapshots: readonly db.LadderSnapshotHistoryRow[],
  nowSec: number,
  mode: LadderVersionMode
): {node: util.Child; isEmpty: boolean} {
  const isArchived = ladder.status === 'archived';
  if (selected.length === 0) {
    return {
      node: <p className='empty-state muted'>No rating history yet.</p>,
      isEmpty: true,
    };
  }

  const stitchByAgent = mode === 'best';
  const endRefSec = isArchived ? (ladder.archivedAt ?? nowSec) : nowSec;
  const nowBucket = snapshotBucketAt(endRefSec);
  const snapsByKey = new Map<number, db.LadderSnapshotHistoryRow[]>();
  for (const s of snapshots) {
    if (s.matches <= 0) continue;
    const key = stitchByAgent ? s.agentId : s.versionId;
    const list = snapsByKey.get(key) ?? [];
    list.push(s);
    snapsByKey.set(key, list);
  }

  interface PlottedPoint {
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

  for (const item of selected) {
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const raw = snapsByKey.get(key) ?? [];

    const byBucket = new Map<number, PlottedPoint>();
    for (const r of raw) {
      const provisional = isProvisionalPoint(r.se, r.rankCurrent);
      const prev = byBucket.get(r.bucketAt);
      // In stitched `best` mode, prefer ranked snapshots over a newly submitted provisional
      // version in the same bucket so early low-match spikes don't override a ranked curve.
      const beatsPrev =
        !prev ||
        (prev.provisional !== provisional ? !provisional : r.elo > prev.elo);
      if (beatsPrev) {
        byBucket.set(r.bucketAt, {
          bucketAt: r.bucketAt,
          versionId: r.versionId,
          version: r.version,
          elo: r.elo,
          se: r.se,
          provisional,
        });
      }
    }

    // Keep live/stitched curves reaching `nowBucket` at current Elo, while letting retired
    // versions end at their last recorded snapshot instead of drawing a flat tail to Today.
    const shouldExtendToNow = stitchByAgent || isArchived || !item.isRetired || byBucket.size === 0;
    if (shouldExtendToNow) {
      const targetBucket = !isArchived && item.isRetired && e.retiredAt !== undefined
        ? snapshotBucketAt(e.retiredAt)
        : nowBucket;
      byBucket.set(targetBucket, {
        bucketAt: targetBucket,
        versionId: e.versionId,
        version: e.version,
        elo: e.elo,
        se: e.se,
        provisional: !isEntryRanked(e),
      });
    }

    const pts = [...byBucket.values()].sort((a, b) => a.bucketAt - b.bucketAt);
    for (const pt of pts) allBucketsSet.add(pt.bucketAt);
    rawSeriesByKey.set(key, pts);
  }

  const allBuckets = [...allBucketsSet].sort((a, b) => a - b);
  const minBucket = allBuckets.length > 0 ? allBuckets[0] : nowBucket;
  const maxBucket = allBuckets.length > 0 ? allBuckets[allBuckets.length - 1] : nowBucket;
  const spanSeconds = Math.max(0, maxBucket - minBucket);
  const showTime = spanSeconds > 0 && spanSeconds < 48 * 3600;

  const seriesByKey = new Map<number, PlottedPoint[]>();
  for (const [key, pts] of rawSeriesByKey) {
    seriesByKey.set(key, downsampleHistorySeries(pts, spanSeconds));
  }

  let minElo = 1350;
  let maxElo = 1800;
  for (const pts of seriesByKey.values()) {
    for (const pt of pts) {
      if (pt.elo - 40 < minElo) minElo = pt.elo - 40;
      if (pt.elo + 40 > maxElo) maxElo = pt.elo + 40;
    }
  }
  const axisMin = Math.min(1350, Math.floor(minElo / 150) * 150);
  const axisMax = Math.max(1800, Math.ceil(maxElo / 150) * 150);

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
  for (let tick = axisMax; tick >= axisMin; tick -= 150) {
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

    if (aIdx === 0 && coords.length >= 2) {
      const band = renderConfidenceBand({
        id: `history-ci-${ladder.id}-${mode}`,
        points: coords.map(c => ({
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
    }

    const strokeW = aIdx === 0 ? '2.25' : aIdx === 1 ? '1.85' : '1.65';
    const isRetiredLine = !isArchived && item.isRetired;
    if (coords.length >= 2) {
      const runs: Array<{provisional: boolean; coords: typeof coords}> = [];
      for (let k = 1; k < coords.length; k++) {
        const segProvisional = coords[k - 1].pt.provisional || coords[k].pt.provisional;
        const lastRun = runs[runs.length - 1];
        if (lastRun?.provisional === segProvisional) {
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
        if (pts[k].versionId !== pts[k - 1].versionId) {
          const cx = mapX(pts[k].bucketAt);
          const cy = mapY(pts[k].elo);
          svgElements.push(
            <circle cx={cx} cy={cy} r='2.5' fill={color} title={pts[k].version} />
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

  const ariaLabel = `${ladder.name} Top Agent Rating History`;
  return {
    node: (
      <figure className='chart'>
        <svg viewBox={`0 0 ${chartWidth} 245`} role='img' aria-label={ariaLabel}>
          {svgDefs.length > 0 && <defs>{svgDefs}</defs>}
          <g stroke='currentColor' stroke-opacity='0.12' stroke-width='1'>
            {gridLines}
          </g>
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
      const cls = heatmapClass(scorePct);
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
      const streak = computeStreakLabel(e);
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
  const ladderStats = l.status !== 'upcoming'
    ? stats.computeLadder({
      db,
      ladder: l,
      entries,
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
      if (siblingEta) {
        expectedOpenAfter = {
          ladderId: settlingSibling.id,
          name: settlingSibling.name,
          href: arena.ladderHref(settlingSibling),
          settlingEta: siblingEta,
        };
      }
    }
  }

  return {
    ...standingsLadder,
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
  const selectedByMode: Record<LadderVersionMode, arena.ClassifiedLadderEntry[]> = {
    active: selectLadderEntriesForMode(classified, 'active'),
    best: selectLadderEntriesForMode(classified, 'best'),
    all: selectLadderEntriesForMode(classified, 'all'),
  };
  const historyAgentIds = new Set<number>();
  for (const mode of LADDER_VERSION_MODES) {
    for (const item of selectedByMode[mode]) historyAgentIds.add(item.entry.agentId);
  }
  const snapshots = historyAgentIds.size > 0
    ? db.getRatingSnapshotsForLadder(l.id, [...historyAgentIds])
    : [];
  const adjacentLos = computeAdjacentLosMap(entries, pairs, l.status);
  const isArchived = l.status === 'archived';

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

  const formatNavItems: util.Child[] = [];
  currentLadders.forEach((other, idx) => {
    if (idx > 0) formatNavItems.push(' — ');
    const href = `/arena/ladders/${encodeURIComponent(other.slot)}/`;
    const isCurrent = other.slot === l.slot;
    formatNavItems.push(
      <li id={other.slot}>
        <a href={href} className='subtle' aria-current={isCurrent ? 'page' : undefined}>
          {isCurrent ? <strong>{other.name}</strong> : other.name}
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
      } else if (isRetired) {
        rankCell = <td className='muted' title='Retired version'>—</td>;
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

      const streak = computeStreakLabel(e);
      const streakCell = <td className='center'>{streak.node}</td>;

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
    const thStreak = 'Current consecutive outright match win/loss streak';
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
    const provisionalText =
      `${provisionalCount} provisional ${provisionalCount === 1 ? 'entry' : 'entries'} remaining`;
    const matchCount = settlingEta?.matchesRemaining ?? 0;
    const matchesText = `~${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`;
    ladderStatusNote = (
      <p className='ladder-status muted'>
        <strong>Settling</strong> — {provisionalText}
        {settlingEta?.estimatedAt !== undefined ? (
          <>
            {' · est. archived '}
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
  } else if (l.status === 'upcoming') {
    const activeUpcoming = entries.filter(
      e => e.role === 'champion' || e.role === 'challenger'
    );
    const distinctUpcoming = new Set(activeUpcoming.map(e => e.agentId)).size;
    const readiness = distinctUpcoming < l.min
      ? `accepting entries (${distinctUpcoming}/${l.min} min)`
      : `${distinctUpcoming} entrants ready`;
    if (settlingSibling) {
      const siblingEta = arena.projectArenaSettlingEtas(db, {
        targetLadderIds: new Set([settlingSibling.id]),
        nowSeconds: nowSec,
      }).get(settlingSibling.id);
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness}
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
        </p>
      );
    } else if (activeUpcoming.length > 0) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness} before matchmaking begins
        </p>
      );
    }
  }

  const historyByMode = {
    active: renderHistorySection(l, selectedByMode.active, snapshots, nowSec, 'active'),
    best: renderHistorySection(l, selectedByMode.best, snapshots, nowSec, 'best'),
    all: renderHistorySection(l, selectedByMode.all, snapshots, nowSec, 'all'),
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
        <label htmlFor='season-select' className='muted'>Season</label>
        <select id='season-select' className='min-select' aria-label='Season'>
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
                  href={`/arena/battles/?slot=${encodeURIComponent(l.slot)}#history`}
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
            resolveHref: (slug, name) => resolveAgentHref(links, slug, name),
            nowSeconds: nowSec,
          })
        )
        : undefined}
      <section
        id='history'
        className={historyByMode.active.isEmpty || isUpcoming ? 'hide' : undefined}
      >
        <h3><a href='#history' className='subtle'>History</a></h3>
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
        <h3><a href='#matchups' className='subtle'>Matchups</a></h3>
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
      <script>{util.raw(LADDER_SCRIPT)}</script>
    </>
  );

  const liveTournament = db.getRunningTournament();
  const ladderHeader = build.injectLiveBanner(
    build.header(<a href='/arena/' className='subtle'>Ladders</a>),
    liveTournament,
    restarting
  );
  return renderer.render({
    id: 'leaderboard',
    title: `Arena — ${l.name} | pkmn.ai`,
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
    return {
      id: l.id,
      slot: l.slot,
      name: l.name,
      format: l.format,
      team: l.team,
      status: l.status as 'settling' | 'archived',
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
  const lastCompletedByLadder = db.getLastCompletedAtByLadder();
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
        {hasPast && <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>}
        <a href={ladderHref} className='subtle' title={fmtTitle}>
          <strong><tt>{l.name}</tt></strong>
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
      const lastTs = lastCompletedByLadder.get(l.id);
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
      const pastLastTs = lastCompletedByLadder.get(past.id);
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
      ladderSummaryRows.push(
        <tr className='season-detail-row hide' data-season-for={l.slot}>
          <td className='season-name-cell'>
            <a href={pastHref} className='subtle' title={pastFmtTitle}>
              <strong><tt>{past.name}</tt></strong>
            </a>{' '}
            <span className='muted'>
              {past.status === 'settling' ? (
                <>
                  (settling
                  {pastSettlingEta?.estimatedAt !== undefined && (
                    <>
                      {' · est. '}
                      <util.Time epoch={pastSettlingEta.estimatedAt} format='date' />
                    </>
                  )}
                  )
                </>
              ) : (
                <>
                  (<util.Time epoch={past.createdAt} format='date' />{' \u2013 '}
                  <util.Time epoch={endTs} format='date' />)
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
        <h3><a href='#ladders' className='subtle'>Ladders</a></h3>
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
        <h3><a href='#tournaments' className='subtle'>Tournaments</a></h3>
        {util.raw(tournamentsSummaryHtml)}
      </section>
      <script>{util.raw(`
  ${util.TABLE_PAGER_SCRIPT}
  document.addEventListener('DOMContentLoaded', () => {
    const laddersSec = document.getElementById('ladders');
    if (!laddersSec) return;
    const toggleSlot = row => {
      const slot = row.getAttribute('data-slot');
      if (!slot) return;
      const open = !row.classList.contains('expanded');
      row.classList.toggle('expanded', open);
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      laddersSec.querySelectorAll('tr[data-season-for="' + slot + '"]').forEach(sub => {
        sub.classList.toggle('hide', !open);
      });
    };
    laddersSec.addEventListener('click', ev => {
      const t = ev.target;
      if (t && t.closest && t.closest('a, button, input, select, label')) return;
      const row = t && t.closest ? t.closest('tr.battle-row[data-slot]') : undefined;
      if (row) toggleSlot(row);
    });
    laddersSec.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const t = ev.target;
      if (t && t.closest && t.closest('a, button, input, select, label')) return;
      const row = t && t.closest ? t.closest('tr.battle-row[data-slot]') : undefined;
      if (row) {
        ev.preventDefault();
        toggleSlot(row);
      }
    });
  });
`)}</script>
    </>
  );

  return renderer.render({
    id: 'arena',
    title: 'Arena | pkmn.ai',
    header: build.injectLiveBanner(build.header('Arena'), db.getRunningTournament(), restarting),
    path: '/arena/',
    style: ARENA_STYLE,
    content: arenaContent,
  });
}

export function renderPokemonOrbsNode(
  pokemon: readonly arena.PokemonHealth[] | undefined
): util.Child {
  if (!pokemon || pokemon.length === 0) return undefined;
  return (
    <span className='hp-orbs' aria-label='Pokémon health'>
      {pokemon.map(m => {
        const tip = `${Math.max(0, Math.min(100, Math.round(m.percent)))}%`;
        return (
          <span className='hp-orb-item'>
            <span className={`hp-orb ${m.color}`} title={tip} role='img' aria-label={tip}>
              {'\u25cf'}
            </span>
            <span className='hp-pct' aria-hidden='true'>{tip}</span>
          </span>
        );
      })}
    </span>
  );
}

function liveDisplaySeats(live: arena.LiveMatch): {
  swapped: boolean;
  p1: arena.LiveSlot;
  p2: arena.LiveSlot;
  activeSlot: 'p1' | 'p2' | undefined;
  winHistory: readonly arena.WinHistoryPoint[] | undefined;
} {
  if (live.game === 2) {
    const activeSlot = live.activeSlot === 'p1'
      ? 'p2'
      : live.activeSlot === 'p2'
        ? 'p1'
        : live.activeSlot;
    return {
      swapped: true,
      p1: live.p2,
      p2: live.p1,
      activeSlot,
      winHistory: swapWinHistory(live.winHistory),
    };
  }
  return {
    swapped: false,
    p1: live.p1,
    p2: live.p2,
    activeSlot: live.activeSlot,
    winHistory: live.winHistory,
  };
}

function renderLiveGame1Side(
  key: 'p1' | 'p2',
  live: arena.LiveMatch,
  matchLabels: {p1: SideDisplayLabel; p2: SideDisplayLabel},
  side: arena.LiveGameSummarySide,
  won: boolean,
  links: AgentLinkContext
): util.Child {
  const slotMeta = live[key];
  const ramText = `${Math.round(side.ram).toLocaleString('en-US')} MiB`;
  const href = resolveAgentHref(links, slotMeta.slug, slotMeta.name);
  const hasInit = side.initMillis !== undefined;
  const hasTp = side.teamPreviewMillis !== undefined;
  return (
    <div className='live-g1-side'>
      <div className='live-g1-top'>
        <span>
          <tt>{key.toUpperCase()}</tt> {renderAgentLink(slotMeta.name, href, won)}{' '}
          <code className='muted'>{slotMeta.version}</code>
        </span>
        {renderPokemonOrbsNode(side.pokemon)}
      </div>
      <div className='live-g1-telemetry'>
        <span className='telemetry-group'>
          <span>
            <tt>{Math.round(side.meanTurnMillis)} ms/turn</tt>
            {(hasInit || hasTp) && (
              <>
                {' '}
                <span className='muted'>
                  (
                  {hasInit && <><tt>{Math.round(side.initMillis!)} ms</tt> init</>}
                  {hasInit && hasTp && ' · '}
                  {hasTp && <><tt>{Math.round(side.teamPreviewMillis!)} ms</tt> preview</>}
                  )
                </span>
              </>
            )}
          </span>
          <span>Bank: <tt>{Math.round(side.bankSeconds)}s</tt></span>
        </span>
        <span className='telemetry-group'>
          <span title='XNU ri_phys_footprint (14 GiB limit)'>
            RAM: <tt>{ramText}</tt>
          </span>
          {side.cpuCores !== undefined && side.cpuCores > 0 && (
            <span title='Host-measured CPU utilization (effective cores)'>
              <tt>{side.cpuCores.toFixed(1)}</tt> CPU
            </span>
          )}
          {side.gpuPercent !== undefined && Math.round(side.gpuPercent) > 0 && (
            <span title='Host-measured Metal GPU utilization'>
              <tt>{Math.round(side.gpuPercent)}%</tt> GPU
            </span>
          )}
        </span>
        {formatPoolTeamCode(
          side.team,
          side.teamAuthor,
          sideLabelText(matchLabels.p1),
          sideLabelText(matchLabels.p2),
          undefined,
          false
        )}
      </div>
    </div>
  );
}

function renderLiveGame1Summary(
  live: arena.LiveMatch,
  matchLabels: {p1: SideDisplayLabel; p2: SideDisplayLabel},
  links: AgentLinkContext
): util.Child {
  const g1 = live.game1Summary;
  if (!g1) return undefined;
  const g1Outcome: 'W' | 'L' | 'T' =
    g1.winnerSlot === 'p1' ? 'W' : g1.winnerSlot === 'p2' ? 'L' : 'T';
  const winnerNode = formatGameWinnerNode(g1Outcome, matchLabels.p1, matchLabels.p2);
  const end = g1.endReason ? formatEndReasonNode(g1.endReason) : undefined;
  return (
    <div className='live-g1' id='live-g1'>
      <div className='live-g1-head'>
        <span className='live-g1-label'>Game 1</span>
        <span>
          {winnerNode} · <tt>{g1.turns} turns</tt>
          {end?.show ? <> · {end.node}</> : undefined}
        </span>
      </div>
      {g1.p1 && g1.p2 ? (
        <div className='live-g1-grid'>
          {renderLiveGame1Side('p1', live, matchLabels, g1.p1, g1.winnerSlot === 'p1', links)}
          {renderLiveGame1Side('p2', live, matchLabels, g1.p2, g1.winnerSlot === 'p2', links)}
        </div>
      ) : undefined}
    </div>
  );
}

function renderLiveSlotCard(
  key: 'p1' | 'p2',
  slotData: arena.LiveSlot,
  live: arena.LiveMatch,
  activeSlot: 'p1' | 'p2' | undefined,
  matchLabels: {p1: SideDisplayLabel; p2: SideDisplayLabel},
  swapped: boolean,
  nowSec: number,
  links: AgentLinkContext
): util.Child {
  const isInit = live.phase === 'init';
  const isPreview = live.phase === 'preview';
  const isRunning = activeSlot === key;
  const otherKey = key === 'p1' ? 'p2' : 'p1';
  const timer = arena.timerSettingsForFormat(live.format);
  const elapsed = isRunning ? Math.max(0, nowSec - live.turnStartedAt) : 0;
  const pausedTurnMax = isPreview ? timer.maxFirstTurnSeconds : timer.maxPerTurnSeconds;
  const budget = isRunning
    ? Math.round(live.turnBudgetSeconds)
    : (isInit ? 60 : Math.min(Math.round(slotData.bankSeconds), pausedTurnMax));
  const bank = isRunning && !isInit && !(timer.timeoutAutoChoose && isPreview)
    ? Math.max(0, Math.round(slotData.bankSeconds - elapsed))
    : Math.round(slotData.bankSeconds);
  const inc = Math.round(live.incrementSeconds);
  const ramPct = ((slotData.ram / 14336) * 100).toFixed(1);
  const href = resolveAgentHref(links, slotData.slug, slotData.name);

  const badge = isRunning ? (
    <span
      className='state-running'
      id={`state-${key}`}
      title={isInit
        ? 'Initializing (waiting for /ready within 60s grace)'
        : 'Currently executing (SIGCONT)'}
    >
      {'\u25cf'} {isInit ? 'INITIALIZING' : 'RUNNING'}
    </span>
  ) : (
    <span
      className='state-paused'
      id={`state-${key}`}
      title={`Frozen by kernel SIGSTOP while ${otherKey.toUpperCase()} computes`}
    >
      PAUSED
    </span>
  );

  const timerTitle = timer.timeoutAutoChoose
    ? `60s /ready init grace + Pokémon Showdown VGC Timer: ${timer.startingSeconds}s Your Time, ` +
      `${timer.maxFirstTurnSeconds}s preview, ${timer.maxPerTurnSeconds}s/turn`
    : `60s /ready init grace + Pokémon Showdown RoomBattleTimer: ${timer.startingSeconds}s ` +
      `max bank, ${timer.graceSeconds}s grace, +${inc}s/turn`;
  const stepLabel = isInit ? 'Init' : 'Turn';

  const turnCls = isRunning ? 'yes' : 'muted';
  const ramText = `${Math.round(slotData.ram).toLocaleString('en-US')} MiB`;
  return (
    <div className={`slot-card ${isRunning ? 'running' : 'paused'}`} id={`slot-${key}`}>
      <div className='slot-top'>
        <span>
          <tt>{key.toUpperCase()}</tt> {renderAgentLink(slotData.name, href, true)}{' '}
          <code className='muted'>{slotData.version}</code>
        </span>
        {renderPokemonOrbsNode(slotData.pokemon)}
        {badge}
      </div>
      <div className='slot-timers' title={timerTitle}>
        <span>
          {stepLabel}: <strong id={`turn-${key}`} className={turnCls}>{elapsed}s</strong>{' '}
          <span className='muted'>/ {budget}s</span>
        </span>
        <span>
          Bank: <strong id={`bank-${key}`}>{bank}s</strong>
          {inc > 0 && <>{' '}<span className='muted'>(+{inc}s/turn)</span></>}
        </span>
      </div>
      <div className='slot-telemetry'>
        <span className='telemetry-group'>
          <span>Last: <tt>{Math.round(slotData.lastTurnMillis)} ms</tt></span>
          <span>Mean: <tt>{Math.round(slotData.meanTurnMillis)} ms/turn</tt></span>
        </span>
        <span className='telemetry-group'>
          <span title='XNU ri_phys_footprint (14 GiB limit)'>
            RAM: <tt>{ramText}</tt> ({ramPct}%)
          </span>
          {slotData.cpuCores !== undefined && slotData.cpuCores > 0 && (
            <span title='Host-measured CPU utilization (effective cores)'>
              <tt>{slotData.cpuCores.toFixed(1)}</tt> CPU
            </span>
          )}
          {slotData.gpuPercent !== undefined && Math.round(slotData.gpuPercent) > 0 && (
            <span title='Host-measured Metal GPU utilization'>
              <tt>{Math.round(slotData.gpuPercent)}%</tt> GPU
            </span>
          )}
        </span>
        {formatPoolTeamCode(
          slotData.team,
          slotData.teamAuthor,
          sideLabelText(matchLabels.p1),
          sideLabelText(matchLabels.p2),
          undefined,
          swapped
        )}
      </div>
      {(live.p1.info || live.p2.info) && (
        <div
          className='slot-ai'
          title={live.coarseTelemetry
            ? 'Live telemetry is rounded and slightly jittered on private-team ladders; ' +
              'exact stats are recorded after the game'
            : undefined}
        >
          {util.raw(
            renderAiStatsHtml(key, slotData.info, {integerWinPct: Boolean(live.coarseTelemetry)})
          )}
        </div>
      )}
    </div>
  );
}

export function renderLivePanelInner(
  liveDoc: arena.LiveDocument | undefined,
  nowSec: number,
  links: AgentLinkContext,
  ladderMeta: Readonly<Record<string, {name: string; href: string; key?: string}>> = {},
  opts: {matchIdHref?: string; hidePickReason?: boolean} = {}
): util.Child {
  if (!liveDoc?.live || liveDoc.stale) {
    const smoke = liveDoc?.smokeTesting;
    const idleBody: util.Child = liveDoc?.stale
      ? 'No active heartbeat — Arena is offline or idle.'
      : smoke
        ? (
          <>
            <span className='yes'>{'\u25cf'}</span> Testing a submission for{' '}
            {renderAgentLink(smoke.name, resolveAgentHref(links, smoke.slug, smoke.name), true)}
            {' — ladder battles will resume shortly.'}
          </>
        )
        : 'No battle currently running — Arena is idle.';
    return (
      <div className='live-idle muted'>
        {idleBody}
        {liveDoc?.runningTournament ? (
          <>
            {' · '}
            <a href={liveDoc.runningTournament.href} className='subtle'>
              <strong>{'\u25cf'} Watch {liveDoc.runningTournament.name} live</strong>
            </a>
          </>
        ) : undefined}
      </div>
    );
  }

  const l = liveDoc.live;
  const hbAge = Math.max(0, nowSec - liveDoc.updatedAt);
  const liveLadder = ladderMeta[l.ladderId] ?? (l.slot ? ladderMeta[l.slot] : undefined);
  const liveKey = liveLadder?.key ?? l.slot;
  const liveLinks: AgentLinkContext = liveKey ? {...links, ladderHash: liveKey} : links;
  const seats = liveDisplaySeats(l);
  const matchLabels = sideDisplayLabels(l.p1, l.p2);
  const seatLabels = seats.swapped
    ? {p1: matchLabels.p2, p2: matchLabels.p1}
    : matchLabels;

  return (
    <>
      <div className='live-header'>
        <span>
          {liveLadder && (
            <>
              <a href={liveLadder.href} className='subtle'>
                <tt><strong>{liveLadder.name}</strong></tt>
              </a>
              {' · '}
            </>
          )}
          {opts.matchIdHref ? (
            <a
              href={opts.matchIdHref}
              className='subtle'
              title='Open full live view on /arena/battles/'
            >
              <code>{l.matchId}</code>
            </a>
          ) : (
            <code>{l.matchId}</code>
          )} · <strong>Game {l.game} / 2</strong>
          {seats.swapped && (
            <>
              {' '}
              <span className='muted' title='Showdown seats and teams swapped for fairness'>
                {'\u21c4'}
              </span>
            </>
          )}
          {l.phase === 'init'
            ? <> · Initializing (<code>/ready</code>)</>
            : (l.phase === 'preview' || l.turn === 0)
              ? <> · Team Preview</>
              : <>, Turn {l.turn}</>}
        </span>
        <span className='muted'>
          {l.startedAt !== undefined && l.startedAt > 0 && (
            <>
              <span {...util.localizedTitle([{prefix: 'Started ', epoch: l.startedAt}])}>
                Elapsed <tt id='live-elapsed'>
                  {util.formatElapsedSeconds(Math.max(0, nowSec - l.startedAt))}
                </tt>
              </span>
              {' · '}
            </>
          )}
          Heartbeat <tt>#{l.heartbeatSeq}</tt> (<tt id='hb-age'>{hbAge}s</tt> ago)
        </span>
      </div>
      {renderLiveGame1Summary(l, matchLabels, liveLinks)}
      <div className='slots-grid'>
        {renderLiveSlotCard(
          'p1', seats.p1, l, seats.activeSlot, matchLabels, seats.swapped, nowSec, liveLinks
        )}
        {renderLiveSlotCard(
          'p2', seats.p2, l, seats.activeSlot, matchLabels, seats.swapped, nowSec, liveLinks
        )}
      </div>
      {(() => {
        const liveAiHtml = renderAiPanelHtml(
          seatLabels.p1.name,
          seatLabels.p2.name,
          seats.p1.info,
          seats.p2.info,
          seats.winHistory,
          {
            showStrip: false,
            activeTurn: l.turn,
            integerWinPct: Boolean(l.coarseTelemetry),
            p1Version: seatLabels.p1.version,
            p2Version: seatLabels.p2.version,
          }
        );
        return liveAiHtml ? <div className='ai-panel'>{util.raw(liveAiHtml)}</div> : undefined;
      })()}
      {!opts.hidePickReason && l.pick && matchmaking.renderPickReason(l.pick)}
    </>
  );
}

export function renderEloDeltaNode(
  p: {eloBefore?: number; eloAfter?: number}
): util.Child {
  if (p.eloBefore === undefined || p.eloAfter === undefined) return '';
  const d = p.eloAfter - p.eloBefore;
  if (d === 0) return '';
  const tip = `${p.eloBefore} \u2192 ${p.eloAfter}`;
  return d > 0
    ? <>{' '}<span className='elo-delta yes' title={tip}>+{d}</span></>
    : <>{' '}<span className='elo-delta no' title={tip}>{d}</span></>;
}

function renderMatchOutcomeDisplay(cat: db.RecentMatchView['category']): {
  p1Win: boolean;
  p2Win: boolean;
  node: util.Child;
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

function isAbnormalEndReason(reason: string): boolean {
  const norm = reason.trim().toLowerCase();
  return Boolean(norm) &&
    norm !== 'normal' &&
    norm !== 'win' &&
    norm !== 'tie' &&
    norm !== 'turn-limit' &&
    !/^tie-\d+-turns$/.test(norm);
}

export function formatEndReasonNode(reason: string): {
  node: util.Child;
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

function formatPoolTeamCode(
  label: string | undefined,
  author: string | undefined,
  p1Name: string,
  p2Name: string,
  redactedClassName?: string,
  swapped?: boolean
): util.Child {
  if (!label) return undefined;
  const {knownTo, hash} = parsePoolTeamLabel(label);
  const seatKnown = knownTo
    ? (swapped ? (knownTo === 'P1' ? 'P2' : 'P1') : knownTo)
    : undefined;
  if (!hash) {
    if (!knownTo || !seatKnown) return undefined;
    const ownerName = knownTo === 'P1' ? p1Name : p2Name;
    const otherName = knownTo === 'P1' ? p2Name : p1Name;
    const tip = `Known to ${seatKnown} (${ownerName}) — drawn from ${ownerName}'s submitted ` +
      `seasonal pool (unknown to ${otherName})`;
    return (
      <span className={redactedClassName} title={tip}>{`Team: ${seatKnown} Known`}</span>
    );
  }
  let tip: string;
  if (knownTo && seatKnown) {
    const ownerName = knownTo === 'P1' ? p1Name : p2Name;
    const otherName = knownTo === 'P1' ? p2Name : p1Name;
    tip = `Known to ${seatKnown} (${ownerName}) — drawn from ${ownerName}'s submitted ` +
      `seasonal pool (unknown to ${otherName})`;
  } else if (author) {
    tip = `Submitted by ${author} — unknown to both players ` +
      `(drawn from ${author}'s submitted seasonal pool)`;
  } else {
    tip = 'Unknown to both players — drawn from a third-party competitor seasonal pool';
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
  p2Side: SideDisplayLabel
): util.Child {
  if (outcome === 'W') {
    return (
      <>
        <span className='yes'>{p1Side.name}</span>
        {p1Side.version ? <> <code className='muted'>{p1Side.version}</code></> : undefined} won
      </>
    );
  }
  if (outcome === 'L') {
    return (
      <>
        <span className='yes'>{p2Side.name}</span>
        {p2Side.version ? <> <code className='muted'>{p2Side.version}</code></> : undefined} won
      </>
    );
  }
  return <span className='muted'>Tie</span>;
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

export function formatGamePlayerTelemetryNode(p: GamePlayerTelemetry): util.Child {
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
          <tt>{meanMillis} ms/turn</tt>
          {(hasInit || hasTp) && (
            <>
              {' '}
              <span className='muted'>
                (
                {hasInit && (
                  <span className='battle-detail-metric'>
                    <tt>{Math.round(p.initMillis!)} ms</tt> init
                  </span>
                )}
                {hasInit && hasTp && ' · '}
                {hasTp && (
                  <span className='battle-detail-metric'>
                    <tt>{Math.round(p.teamPreviewMillis!)} ms</tt> preview
                  </span>
                )}
                )
              </span>
            </>
          )}
        </span>
        <span className='battle-detail-metric'>Bank <tt>{bankSeconds}s</tt></span>
      </span>
      <span className='telemetry-group'>
        <span className='battle-detail-metric'>RAM <tt>{ramStr}</tt></span>
        {hasCpu && (
          <span
            className='battle-detail-metric'
            title='Host-measured CPU utilization (effective cores)'
          >
            <tt>{p.cpuCores!.toFixed(1)}</tt> CPU
          </span>
        )}
        {hasGpu && (
          <span
            className='battle-detail-metric'
            title='Host-measured Metal GPU utilization'
          >
            <tt>{Math.round(p.gpuPercent!)}%</tt> GPU
          </span>
        )}
      </span>
    </span>
  );
}

// Renders the inline expandable detail panel inside a battle history table row.
// `P1`/`P2` always reflect actual Pokémon Showdown seats for that game (matching the live slot
// cards, replay telemetry, and Showdown battle viewer): Game 1 seats Match P1 in `P1` with Team 1
// and Match P2 in `P2` with Team 2; Game 2 swaps seats and teams under the identical `@pkmn/sim`
// PRNG seed, so Match P2 sits in `P1` with Team 1 and Match P1 sits in `P2` with Team 2.
export function battleInlineDetailHtml(
  m: arena.BattleHistoryEntry,
  opts?: {hideLadder?: boolean}
): string {
  const hideLadder = Boolean(opts?.hideLadder);
  const {p1: p1Side, p2: p2Side} = sideDisplayLabels(m.p1, m.p2);
  const p1Text = sideLabelText(p1Side);
  const p2Text = sideLabelText(p2Side);

  const [g1, g2] = m.games;
  const end1 = formatEndReasonNode(g1.endReason);
  const end2 = formatEndReasonNode(g2.endReason);

  const t1CodeG1 = formatPoolTeamCode(
    m.p1.teamLabel, m.p1.teamAuthor, p1Text, p2Text, 'battle-detail-metric', false
  );
  const t2CodeG1 = formatPoolTeamCode(
    m.p2.teamLabel, m.p2.teamAuthor, p1Text, p2Text, 'battle-detail-metric', false
  );
  const t1CodeG2 = formatPoolTeamCode(
    m.p1.teamLabel, m.p1.teamAuthor, p1Text, p2Text, 'battle-detail-metric', true
  );
  const t2CodeG2 = formatPoolTeamCode(
    m.p2.teamLabel, m.p2.teamAuthor, p1Text, p2Text, 'battle-detail-metric', true
  );

  const hasReplay = Boolean(g1.logHref || g2.logHref);
  const coarseChart = m.teamMode !== 'random';
  const chartTitle = coarseChart
    ? (m.teamMode === 'pools' && m.ladderStatus !== 'settling' && m.ladderStatus !== 'archived'
      ? 'Win probability is rounded and slightly jittered on private-team ladders; ' +
        'exact replays are published once the ladder stops accepting entries'
      : 'Win probability is rounded and slightly jittered on private-team ladders')
    : undefined;
  const g1ChartOpts: AiWinChartOptions = {
    integerWinPct: coarseChart,
    compact: true,
    title: chartTitle,
    p1Name: p1Text,
    p2Name: p2Text,
  };
  const g2ChartOpts: AiWinChartOptions = {
    integerWinPct: coarseChart,
    compact: true,
    title: chartTitle,
    p1Name: p2Text,
    p2Name: p1Text,
  };
  const g1ChartHtml = !g1.logHref ? renderAiWinChartHtml(g1.winHistory, g1ChartOpts) : '';
  const g2ChartHtml = !g2.logHref
    ? renderAiWinChartHtml(swapWinHistory(g2.winHistory), g2ChartOpts)
    : '';

  const renderDetailLine = (
    seat: 'P1' | 'P2',
    sideLabel: SideDisplayLabel,
    won: boolean,
    teamCode: util.Child,
    side: db.RecentMatchGameStats
  ): util.Child => {
    const labelNode = (
      <span>
        <tt>{seat}</tt> {renderSideLabelNode(sideLabel, won)}
        {teamCode ? <> · {teamCode}</> : undefined}
      </span>
    );
    const orbsNode = renderPokemonOrbsNode(side.pokemon);
    return (
      <div className='battle-detail-line'>
        {orbsNode ? (
          <div className='battle-detail-side'>
            {labelNode}
            {orbsNode}
          </div>
        ) : labelNode}
        {formatGamePlayerTelemetryNode(side)}
      </div>
    );
  };

  return String(
    <div
      className='battle-detail'
      data-match-id={hasReplay ? m.id : undefined}
      data-p1-name={hasReplay ? p1Side.name : undefined}
      data-p2-name={hasReplay ? p2Side.name : undefined}
      data-p1-version={hasReplay ? p1Side.version : undefined}
      data-p2-version={hasReplay ? p2Side.version : undefined}
      data-g1-log={g1.logHref}
      data-g2-log={g2.logHref}
    >
      <div className='battle-detail-meta'>
        <span>
          {!hideLadder && m.ladderHref && m.ladderName && (
            <>
              <a href={m.ladderHref} className='subtle'>
                <tt><strong>{m.ladderName}</strong></tt>
              </a>
              {' · '}
            </>
          )}
          <util.Time epoch={m.completedAt} className='muted' />
          {m.durationSeconds !== undefined && m.durationSeconds > 0 && (
            <>
              {' · '}
              <span
                className='muted'
                title={m.durationEstimated ? 'Estimated match wall time' : 'Match wall time'}
              >
                <tt>
                  {m.durationEstimated ? '~' : ''}
                  {util.formatElapsedSeconds(m.durationSeconds)}
                </tt>
              </span>
            </>
          )}
        </span>
      </div>
      <div className='battle-detail-grid'>
        <div className='battle-detail-card'>
          <div className='battle-detail-title'>
            <span>Game 1</span>
            <span className='battle-detail-sub'>
              {formatGameWinnerNode(g1.outcome, p1Side, p2Side)} ·{' '}
              <tt>{g1.turns} turns</tt>
              {end1.show ? <> · {end1.node}</> : undefined}
            </span>
          </div>
          {renderDetailLine('P1', p1Side, g1.outcome === 'W', t1CodeG1, g1.p1)}
          {renderDetailLine('P2', p2Side, g1.outcome === 'L', t2CodeG1, g1.p2)}
          {g1ChartHtml ? util.raw(g1ChartHtml) : undefined}
        </div>
        <div className='battle-detail-card'>
          <div className='battle-detail-title'>
            <span>
              Game 2{' '}
              <span
                className='battle-detail-swap'
                title='Showdown seats and teams swapped for fairness'
              >
                {'\u21c4'}
              </span>
            </span>
            <span className='battle-detail-sub'>
              {formatGameWinnerNode(g2.outcome, p1Side, p2Side)} ·{' '}
              <tt>{g2.turns} turns</tt>
              {end2.show ? <> · {end2.node}</> : undefined}
            </span>
          </div>
          {renderDetailLine('P1', p2Side, g2.outcome === 'L', t1CodeG2, g2.p2)}
          {renderDetailLine('P2', p1Side, g2.outcome === 'W', t2CodeG2, g2.p1)}
          {g2ChartHtml ? util.raw(g2ChartHtml) : undefined}
        </div>
      </div>
    </div>
  );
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
    const entry = {name: l.name, href: arena.ladderHref(l), key: arena.ladderKey(l)};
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
      name: current ? current.name : l.slot.toUpperCase(),
    });
  }
  const activeSlot: 'all' | db.LadderSlot =
    initialSlot && seenSlots.has(initialSlot as db.LadderSlot)
      ? initialSlot as db.LadderSlot
      : 'all';
  const recentMatches = liveDoc && (liveDoc.pageSize ?? recentMatchesLimit) === recentMatchesLimit
    ? liveDoc.recentMatches
    : arena.enrichMatchViews(publicDir, db, db.getRecentMatches(recentMatchesLimit));
  const totalMatches = countsBySlot.all ?? recentMatches.length;
  const historyMatches = activeSlot === 'all'
    ? recentMatches
    : arena.enrichMatchViews(publicDir, db, db.getMatchesPage({
      slot: activeSlot,
      limit: recentMatchesLimit,
      offset: 0,
      knownTotal: countsBySlot[activeSlot] ?? 0,
    }).matches);
  const historyTotal = activeSlot === 'all'
    ? totalMatches
    : (countsBySlot[activeSlot] ?? historyMatches.length);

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
        <label htmlFor={`bf-${s.slot}`}>{s.name}</label>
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
    historyMatches.map(m => {
      const r = renderMatchOutcomeDisplay(m.category);
      const mKey = ladderMeta[m.ladderId]?.key ?? m.slot;
      const p1Href = resolveAgentHref(links, m.p1.slug, m.p1.name, mKey);
      const p2Href = resolveAgentHref(links, m.p2.slug, m.p2.name, mKey);

      const [g1, g2] = m.games;
      const b1 = Math.round(Math.min(g1.p1.bankSeconds, g2.p1.bankSeconds));
      const b2 = Math.round(Math.min(g1.p2.bankSeconds, g2.p2.bankSeconds));
      const reasonSuffix =
        isAbnormalEndReason(g1.endReason) || isAbnormalEndReason(g2.endReason)
          ? ` · End: ${g1.endReason}/${g2.endReason}`
          : '';
      const cpuSuffix = m.p1.cpuCores !== undefined && m.p2.cpuCores !== undefined
        ? ` · ${m.p1.cpuCores.toFixed(1)}/${m.p2.cpuCores.toFixed(1)} CPU`
        : '';
      const hasGpu =
        (m.p1.gpuPercent !== undefined && Math.round(m.p1.gpuPercent) > 0) ||
        (m.p2.gpuPercent !== undefined && Math.round(m.p2.gpuPercent) > 0);
      const gpuSuffix = hasGpu
        ? ` · ${Math.round(m.p1.gpuPercent ?? 0)}%/${Math.round(m.p2.gpuPercent ?? 0)}% GPU`
        : '';
      const tip =
        `${m.category} · ${Math.round(m.p1.meanTurnMillis)}ms/` +
        `${Math.round(m.p2.meanTurnMillis)}ms · Bank ${b1}s/${b2}s · RAM ` +
        `${Math.round(m.p1.peakRam).toLocaleString('en-US')}M/` +
        `${Math.round(m.p2.peakRam).toLocaleString('en-US')}M` +
        `${cpuSuffix}${gpuSuffix}${reasonSuffix}`;

      const rel = formatRelativeTime(nowSec, m.completedAt);
      const detailHtml = battleInlineDetailHtml(m);
      return (
        <>
          <tr
            id={m.id}
            className='battle-row'
            data-fmt={m.slot}
            tabIndex={0}
            aria-expanded='false'
          >
            <td>
              <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
              <code>{m.id}</code>
            </td>
            <td>
              {renderAgentLink(m.p1.name, p1Href, r.p1Win)}{' '}
              <code className='muted'>{m.p1.version}</code>
              {renderEloDeltaNode(m.p1)}
            </td>
            <td>
              {renderAgentLink(m.p2.name, p2Href, r.p2Win)}{' '}
              <code className='muted'>{m.p2.version}</code>
              {renderEloDeltaNode(m.p2)}
            </td>
            <td className='center' title={tip}>{r.node}</td>
            <td
              className='num muted'
              data-ts={m.completedAt}
              {...util.localizedTitle([{epoch: m.completedAt}])}
            >
              {rel}
            </td>
          </tr>
          <tr className='battle-detail-row hide' data-detail-for={m.id}>
            <td colSpan={5}>{util.raw(detailHtml)}</td>
          </tr>
        </>
      );
    })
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
          <h3><a href='#live' className='subtle'>Live</a></h3>
          <label className='live-hp-toggle muted'>
            <input type='checkbox' id='live-hp-pct' />
            <span>Show HP %</span>
          </label>
        </div>
        <div className='live-panel' id='live-panel-wrap'>
          <div id='live-panel'>
            {renderLivePanelInner(liveDoc, nowSec, links, ladderMeta)}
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
          <h3><a href='#history' className='subtle'>History</a></h3>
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
      <script>
        {util.raw(buildBattlesScript(
          safeInlineJson(initialState),
          safeInlineJson(agentLinks),
          safeInlineJson(ladderMeta)
        ))}
      </script>
    </>
  );

  return renderer.render({
    id: 'battles',
    title: 'Arena — Battles | pkmn.ai',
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
      res.writeHead(302, {Location: '/arena/'});
      res.end();
    });
  }

  for (const prefix of BATTLE_REDIRECT_ALIASES) {
    app.get(prefix, (_req, res) => {
      res.writeHead(302, {Location: '/arena/battles/'});
      res.end();
    });
    app.get(`${prefix}.json`, (_req, res) => {
      res.writeHead(302, {Location: '/arena/battles.json'});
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
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.log$/.test(rawFile) ||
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
      const lines = rawText.replace(/\n$/, '').split('\n');
      const {p1Lines, p2Lines} = arena.extractPerspectiveLogs(lines);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(JSON.stringify({lines, p1Lines, p2Lines}));
      return;
    }
    if (side === 'p1' || side === 'p2') {
      const lines = rawText.replace(/\n$/, '').split('\n');
      const {p1Lines, p2Lines} = arena.extractPerspectiveLogs(lines);
      const chosen = side === 'p2' ? p2Lines : p1Lines;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(`${chosen.join('\n')}\n`);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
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
