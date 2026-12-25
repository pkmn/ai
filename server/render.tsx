import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import polka from 'polka';
import * as yaml from 'yaml';

import {AVATARS_DIR} from '../db';
import type * as db from '../db';
import * as build from '../static/build';
import * as projects from '../static/projects';
import * as battlesUi from '../static/ui/battles';
import * as fmt from '../static/ui/format';
import * as util from '../static/util';

import * as arena from './arena';
import * as badges from './badges';
import {renderClientScript} from './bundle';
import * as httpUtil from './http';
import * as profile from './profile';
import {renderBattlesPage} from './render/battles';
import {buildStandingsDocument, renderArenaHubHtml} from './render/hub';
import {
  buildLadderDocument,
  buildLadderTeamsDocument,
  renderLadderHtml,
} from './render/ladder';
import * as stats from './stats';
import * as teams from './teams';
import * as tournaments from './tournaments';
import * as ui from './ui';
import type * as wiki from './wiki';

export type {
  ArchivedLadderSummary,
  ArenaTournamentSummary,
  ExpectedOpenAfterSummary,
  LadderDocument,
  LadderPairingSummary,
  LadderSnapshotPoint,
  LadderTeamsDocument,
  PairingAgentSummary,
  StandingsDocument,
  StandingsEntry,
  StandingsLadder,
} from './render/ladder';

export const PUBLIC_DIR = util.root('public');
export const STATIC_DIR =
  process.env.MOCK === '1' ? util.root('.mock', 'static') : util.root('static');

export const AI_PANEL_STYLE = ui.AI_PANEL_STYLE;
export const LIVE_PANEL_STYLE = ui.LIVE_PANEL_STYLE;
export const ARENA_STYLE = ui.ARENA_STYLE;

export const FORMAT_TITLES = ui.FORMAT_TITLES;
export const renderAiWinChartHtml = ui.renderAiWinChartHtml;
export const renderAiPanelHtml = ui.renderAiPanelHtml;
export const formatGamePlayerTelemetryNode = fmt.formatGamePlayerTelemetryNode;
export const liveDisplaySeats = battlesUi.liveDisplaySeats;
export const battleInlineDetailHtml = battlesUi.battleInlineDetailHtml;

export interface Options {
  db: db.Database;
  arena: arena.Handle;
  wiki?: wiki.Wiki;
  publicDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  now?: () => number;
}

export type ProjectMeta = ui.ProjectMeta;
export type LogoSize = ui.LogoSize;
export type AgentLinkContext = ui.AgentLinkContext;
export type StreakDisplayInput = ui.StreakDisplayInput;
export type AdjacentLosOptions = ui.AdjacentLosOptions;
export type MatchRecordCounts = ui.MatchRecordCounts;
export type EloAxis = ui.EloAxis;
export type ConfidenceBandPoint = ui.ConfidenceBandPoint;

export const resolveAgentHref = ui.resolveAgentHref;
export const formatShortDay = ui.formatShortDay;
export const formatStreakTooltip = ui.formatStreakTooltip;
export const computeStreakDisplay = ui.computeStreakDisplay;
export const STREAK_HEADER_TITLE = ui.STREAK_HEADER_TITLE;
export const computeAdjacentLosMap = ui.computeAdjacentLosMap;
export const WTL_HEADER_TITLE = ui.WTL_HEADER_TITLE;
export const perspectiveMatchCounts = ui.perspectiveMatchCounts;
export const formatMatchRecordTooltip = ui.formatMatchRecordTooltip;
export const computeEloAxis = ui.computeEloAxis;
export const renderConfidenceBand = ui.renderConfidenceBand;
export const renderSeasonDividers = ui.renderSeasonDividers;
export const HISTORY_PLOT_MAX_SE = ui.HISTORY_PLOT_MAX_SE;
export const isPlottableHistorySe = ui.isPlottableHistorySe;
export const downsampleHistorySeries = ui.downsampleHistorySeries;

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

export const formatRelativeTime = fmt.formatRelativeTime;

export const renderLivePanelInner = ui.renderLivePanelInner;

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

  const {sendWithEtag} = httpUtil;

  const sendJsonNotFound = (res: http.ServerResponse, message = 'Not found.') => {
    httpUtil.sendJson(res, 404, {error: message}, {cacheControl: 'no-store'});
  };

  const sendHtmlNotFound = (res: http.ServerResponse) => {
    httpUtil.sendErrorHtml(res, 404, db.getRunningTournament());
  };

  const paramStr = httpUtil.decodeParam;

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

  httpUtil.registerJsonMirror(app, '/arena', handleArenaHub);

  const handleBattles = (req: http.IncomingMessage, res: http.ServerResponse, asJson: boolean) => {
    const nowSec = getNowSec();
    const liveDoc = arenaHandle.getLiveDocument();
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

  httpUtil.registerJsonMirror(app, '/arena/battles', handleBattles);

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

  httpUtil.registerJsonMirror(app, '/arena/stats', handleStats);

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
      if (arena.isDeferredPublicLadder(ladder)) {
        arena.promotePrivateLadderLogs(publicDir, ladder!.id);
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
        content: `${String(projectsPage.content)}${String(renderClientScript('client-projects'))}`,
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
