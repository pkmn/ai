import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

import {Teams} from '@pkmn/sim';
import polka from 'polka';

import {ALL_SLOTS, Database, parseLaddersYaml} from '../db';
import type * as db from '../db';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as badges from '../server/badges';
import {buildClientAssets, bundleClient, escapeInlineScript} from '../server/bundle';
import * as profile from '../server/profile';
import * as profileViews from '../server/profile/views';
import * as ratings from '../server/ratings';
import * as render from '../server/render';
import {formatPoolTeamLabel} from '../server/teams';
import * as tournaments from '../server/tournaments';
import * as ui from '../server/ui';
import * as viewer from '../server/viewer';
import * as wiki from '../server/wiki';
import {renderer, syncStaticLiveBanner} from '../static/build';
import * as battlesUi from '../static/ui/battles';
import * as fmt from '../static/ui/format';
import * as historyChart from '../static/ui/history-chart';
import * as matchmakingUi from '../static/ui/matchmaking';
import * as profileUi from '../static/ui/profile';
import * as util from '../static/util';
import {Fragment, h as jsx, raw, root} from '../static/util';
import {hashTeam} from '../teams';
import {generateValidVgcTeams} from '../tools/mock';
import {runPkmnCli} from '../tools/pkmn';

function forceLadderActive(database: Database, id: string) {
  database.db.prepare("UPDATE ladders SET status = 'active', archived_at = NULL WHERE id = ?")
    .run(id);
}

const NOW = 1_762_800_000;
const DAY_1 = 1_761_800_000;
const DAY_2 = 1_762_664_000;
const DAY_3 = 1_762_750_400;
const ARENA_SECRET = 'test-arena-render-secret';

const VGC_PASTES_FP = generateValidVgcTeams(20, 0);
const VGC_PASTES_JAX = generateValidVgcTeams(20, 1);

const TEST_PROJECTS_YAML = `
- name: Foul Play
  active: 2019
  license: GPL-3.0
  source: https://github.com/pmariglia/showdown
  arena:
    owners:
      pmariglia: pmariglia.535629
- name: Metamon
  active: 2024
  license: MIT
  source: https://github.com/UT-Austin-RPL/metamon
  arena:
    owners:
      jake: jake.20001
- name: Jaxcalibur
  active: 2026
  arena:
    owners:
      jaxdev: jaxdev.30001
- name: Athena
  active: [2020, 2023]
  arena:
    owners:
      athenadev: athenadev.40001
- name: Technical Machine
  active: 2010
  license: BSL-1.0
  source: https://github.com/davidstone/technical-machine
  arena:
    owners:
      davidstone: davidstone.50001
`;

function syncTestProjects(database: Database, avatarsDir?: string, now?: number) {
  database.syncProjectsFromYaml(TEST_PROJECTS_YAML, avatarsDir, now);
  for (const slug of ['foul-play', 'metamon', 'jaxcalibur', 'athena']) {
    database.setAgentLadders(slug, ALL_SLOTS, now);
  }
}

function createVersionAndPassSmoke(
  database: db.Database,
  agentSlug: string,
  version: string,
  ladders: string[],
  createdAt: number
): number {
  const agent = database.getAgentBySlug(agentSlug);
  if (!agent) throw new Error(`Missing agent ${agentSlug}`);
  const dev = database.getDevelopersForAgent(agent.id)[0];
  if (!dev) throw new Error(`Missing developer for ${agentSlug}`);
  const ver = database.createSubmission({
    agentId: agent.id,
    developerId: dev.id,
    version,
    package: 'bundle',
    url: `https://github.com/pkmn/${agentSlug}-${version}.tar.zst`,
    sha256: version.padEnd(64, 'a').slice(0, 64),
    ladderIds: ladders,
    now: createdAt,
  });
  database.applySubmissionStatus({
    versionId: ver.id,
    smokeStatus: 'passed',
    unpackedBytes: 20_000_000,
    smokeDurationMillis: 1200,
    smokeTurnMillis: 250,
    smokePeakRam: 512,
    now: createdAt + 5,
  });
  return ver.id;
}

let matchSeq = 0;
function playMatch(
  database: db.Database,
  ladderId: string,
  p1VersionId: number,
  p2VersionId: number,
  g1: ratings.GameOutcome,
  g2: ratings.GameOutcome,
  completedAt: number
) {
  matchSeq++;
  const hex = matchSeq.toString(16).padStart(10, '0');
  const formatPrefix = ladderId.startsWith('gen3ou') ? 'gen3ou' : 'gen1ou';
  const cat = `${g1}${g2}` as ratings.MatchCategory;
  database.recordCompletedMatch({
    match: {
      id: `${formatPrefix}-${hex}`,
      ladderId,
      p1VersionId,
      p2VersionId,
      seed: `1,2,3,${matchSeq}`,
      category: cat,
      games: [
        {
          outcome: g1,
          turns: 28,
          endReason: 'normal',
          p1: {peakRam: 1180, bankSeconds: 150, meanTurnMillis: 390},
          p2: {peakRam: 1420, bankSeconds: 148, meanTurnMillis: 480},
        },
        {
          outcome: g2,
          turns: 32,
          endReason: 'normal',
          p1: {peakRam: 1180, bankSeconds: 142, meanTurnMillis: 390},
          p2: {peakRam: 1420, bankSeconds: 136, meanTurnMillis: 480},
        },
      ],
      completedAt,
    },
  });
}

function seedStaticPublicAssets(tmpPublic: string) {
  fs.mkdirSync(tmpPublic, {recursive: true});
  const realPublic = root('public');
  for (const name of ['index.html', 'favicon.svg', 'cc.svg', 'by.svg', 'sa.svg', 'llms.txt']) {
    const src = path.join(realPublic, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpPublic, name));
  }
  for (const name of fs.readdirSync(realPublic)) {
    if (
      (name.endsWith('.png') && name.startsWith('favicon')) ||
      (name.startsWith('index.') && name.endsWith('.css'))
    ) {
      fs.copyFileSync(path.join(realPublic, name), path.join(tmpPublic, name));
    }
  }
  for (const dir of [
    'glossary', 'research', 'concepts', 'arena/rules', 'release', 'background', 'chat', 'account',
    'wiki',
  ]) {
    const srcDir = path.join(realPublic, dir);
    if (fs.existsSync(srcDir)) {
      fs.cpSync(srcDir, path.join(tmpPublic, dir), {recursive: true});
    }
  }
  for (const stub of ['arena', 'projects', 'chat', 'account', 'wiki']) {
    const stubDir = path.join(tmpPublic, stub);
    fs.mkdirSync(stubDir, {recursive: true});
    const stubIdx = path.join(stubDir, 'index.html');
    if (!fs.existsSync(stubIdx)) fs.writeFileSync(stubIdx, '');
  }
}

interface RenderHarnessOptions {
  db: db.Database;
  publicDir: string;
  staticDir?: string;
  avatarsDir?: string;
  wiki?: wiki.Wiki;
  liveDoc?: arena.LiveDocument;
  tournamentBroadcast?: tournaments.LiveBroadcast;
  now?: number | (() => number);
  withViewer?: boolean;
  syncBanner?: boolean;
}

type RenderHarness = Awaited<ReturnType<typeof startRenderHarness>>;
type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

// Reuse a single listening TCP socket across sequential `startRenderHarness` calls so rapid
// ephemeral-port churn + `closeAllConnections()` never trips macOS loopback TIME_WAIT ETIMEDOUT.
let sharedServer: http.Server | undefined;
let sharedBaseUrl: string | undefined;
let sharedHandler: RequestHandler | undefined;

async function ensureSharedServer(): Promise<string> {
  if (sharedServer && sharedBaseUrl) return sharedBaseUrl;
  sharedServer = http.createServer((req, res) => {
    if (!sharedHandler) {
      res.statusCode = 503;
      res.end('No active test handler');
      return;
    }
    sharedHandler(req, res);
  });
  await new Promise<void>(resolve => sharedServer!.listen(0, '127.0.0.1', resolve));
  const port = (sharedServer.address() as {port: number}).port;
  sharedBaseUrl = `http://127.0.0.1:${port}`;
  return sharedBaseUrl;
}

afterAll(async () => {
  if (!sharedServer) return;
  const srv = sharedServer;
  sharedServer = undefined;
  sharedBaseUrl = undefined;
  sharedHandler = undefined;
  const closed = new Promise<void>(resolve => srv.close(() => resolve()));
  srv.closeAllConnections();
  await closed;
});

async function startRenderHarness(opts: RenderHarnessOptions) {
  const nowOpt = opts.now;
  const getNow: () => number = typeof nowOpt === 'function'
    ? nowOpt
    : () => nowOpt ?? NOW;

  if (opts.withViewer) viewer.renderPage(opts.publicDir);
  if (opts.syncBanner) syncStaticLiveBanner(opts.publicDir, opts.db.getRunningTournament());

  const app = polka();
  const arenaHandle = arena.register(app, {
    db: opts.db,
    arenaSecret: ARENA_SECRET,
    sessionSecret: 'test-session-secret',
    publicDir: opts.publicDir,
    now: getNow,
    onUpdate: reason => {
      if (reason === 'tournament-status') {
        syncStaticLiveBanner(opts.publicDir, opts.db.getRunningTournament());
      }
    },
  });
  if (opts.liveDoc) {
    arenaHandle.setLiveState({
      live: opts.liveDoc.live,
      stale: opts.liveDoc.stale,
      restarting: opts.liveDoc.restarting,
      smokeTesting: opts.liveDoc.smokeTesting,
      updatedAt: opts.liveDoc.updatedAt,
    });
  }
  if (opts.tournamentBroadcast) {
    arenaHandle.setTournamentBroadcast(opts.tournamentBroadcast);
  }

  render.register(app, {
    db: opts.db,
    arena: arenaHandle,
    wiki: opts.wiki,
    publicDir: opts.publicDir,
    staticDir: opts.staticDir,
    avatarsDir: opts.avatarsDir,
    now: getNow,
  });

  const handler: RequestHandler = (req, res) => {
    void app.handler(req as polka.Request, res);
  };
  let baseUrl: string;
  let dedicatedServer: http.Server | undefined;
  if (!sharedHandler) {
    sharedHandler = handler;
    baseUrl = await ensureSharedServer();
  } else {
    dedicatedServer = http.createServer(handler);
    await new Promise<void>(resolve => dedicatedServer!.listen(0, '127.0.0.1', resolve));
    const port = (dedicatedServer.address() as {port: number}).port;
    baseUrl = `http://127.0.0.1:${port}`;
  }

  return {
    baseUrl,
    arenaHandle,
    getRaw: (route: string, init?: RequestInit) => fetch(`${baseUrl}${route}`, init),
    getText: async (route: string, init?: RequestInit) => {
      const res = await fetch(`${baseUrl}${route}`, init);
      expect({route, status: res.status}).toEqual({route, status: 200});
      return res.text();
    },
    getJson: async <T>(route: string): Promise<T> => {
      const res = await fetch(`${baseUrl}${route}`);
      expect({route, status: res.status}).toEqual({route, status: 200});
      return res.json() as Promise<T>;
    },
    close: async () => {
      arenaHandle.close();
      if (dedicatedServer) {
        const closed = new Promise<void>(resolve => dedicatedServer.close(() => resolve()));
        dedicatedServer.closeAllConnections();
        await closed;
      } else if (sharedHandler === handler) {
        sharedHandler = undefined;
      }
    },
  };
}

describe('dom TSX renderer', () => {
  test('escapes string children while preserving raw Html fragments', () => {
    const out = String(jsx('div', undefined, raw('<span>ok</span>'), '|', '<script>'));
    expect(out).toBe('<div><span>ok</span>|&lt;script&gt;</div>');
  });

  test('maps JSX attributes with void element support', () => {
    const out = String(
      jsx(
        'label',
        {
          className: 'pill',
          htmlFor: 'chk',
          hidden: false,
          draggable: false,
          'aria-expanded': false,
        },
        jsx('input', {id: 'chk', type: 'checkbox', checked: true, required: true})
      )
    );
    expect(out).toBe(
      '<label class="pill" for="chk" draggable="false" aria-expanded="false">' +
      '<input id="chk" type="checkbox" checked required></label>'
    );
  });

  test('serializes camelCase inline style properties to kebab-case', () => {
    const out = String(
      jsx('div', {style: {width: '320px', opacity: 0.5, backgroundColor: 'red'}})
    );
    expect(out).toBe('<div style="width:320px;opacity:0.5;background-color:red"></div>');
  });

  test('preserves CSS custom properties in inline style objects', () => {
    const out = String(jsx('div', {style: {'--accent': '#fff'}}));
    expect(out).toBe('<div style="--accent:#fff"></div>');
  });

  test('renders Fragment nodes alongside function components', () => {
    const Badge = (props: {label: string; children?: unknown}) =>
      jsx('span', {className: 'badge'}, props.label, ':', props.children as string);
    const out = String(jsx(Fragment, undefined, jsx(Badge, {label: 'v'}, '1.0')));
    expect(out).toBe('<span class="badge">v:1.0</span>');
  });
});

describe('SSR response headers', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;
  let h: RenderHarness;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-hdr-'));
    tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    const avatarsDir = path.join(tmpDir, 'svg-avatars');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(
      path.join(avatarsDir, 'foul-play.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(avatarsDir, 'magpie.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.ink{fill:#121316}' +
      '@media (prefers-color-scheme: dark){.ink{fill:#f5f6f8}}</style>' +
      '<rect class="ink" width="10" height="10"/></svg>',
      'utf8'
    );

    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2019
  arena:
    logo: foul-play.svg
    owners:
      pmariglia: pmariglia.535629
- name: Magpie
  active: 2025
  arena:
    logo: {file: magpie.svg, width: 168, height: 168}
    owners:
      open-cover: opencover.723102
`, avatarsDir, NOW);
    db.setAgentLadders('foul-play', ALL_SLOTS, NOW);
    db.setAgentLadders('magpie', ALL_SLOTS, NOW);
    createVersionAndPassSmoke(db, 'foul-play', '1.0.0', ['gen1ou20261109'], DAY_1);
    h = await startRenderHarness({db, publicDir: tmpPublic, avatarsDir});
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('serves ETag revalidation with 304 Not Modified on SSR routes', async () => {
    for (const route of ['/arena/', '/arena/index.json', '/arena/ladders/rby/', '/projects/']) {
      const res = await h.getRaw(route);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      const etag = res.headers.get('etag');
      expect(etag).toBeTruthy();
      const reval = await h.getRaw(route, {headers: {'If-None-Match': etag!}});
      expect(reval.status).toBe(304);
    }
  });

  test('returns 304 Not Modified on SSR routes for weak gzip If-None-Match tags', async () => {
    const res = await h.getRaw('/arena/');
    const etag = res.headers.get('etag')!;
    expect(
      (await h.getRaw('/arena/', {headers: {'If-None-Match': `W/${etag}`}})).status
    ).toBe(304);
    expect(
      (await h.getRaw('/arena/', {headers: {'If-None-Match': `"stale", W/${etag}`}})).status
    ).toBe(304);
    expect(
      (await h.getRaw('/arena/', {headers: {'If-None-Match': `w/${etag}`}})).status
    ).toBe(200);
  });

  test('serves SVG project logos with strict CSP sandbox headers', async () => {
    const svgRes = await h.getRaw('/projects/foul-play.svg');
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(svgRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('renders single img tag without theme variants for un-themed SVG logos', async () => {
    const html = await h.getText('/projects/foul-play/');
    expect(html).toContain('class="project-logo" src="/projects/foul-play.svg?v=');
    expect(html).not.toContain('class="project-logo project-logo-light"');
    expect(html).not.toContain('class="project-logo project-logo-dark"');
    expect((await h.getRaw('/projects/foul-play.light.svg')).status).toBe(404);
    expect((await h.getRaw('/projects/foul-play.dark.svg')).status).toBe(404);
  });

  test('renders light and dark img variants for color-scheme SVG logos', async () => {
    const html = await h.getText('/projects/magpie/');
    expect(html).toContain(
      'class="project-logo project-logo-light" src="/projects/magpie.light.svg?v='
    );
    expect(html).toContain(
      'class="project-logo project-logo-dark" src="/projects/magpie.dark.svg?v='
    );
    expect(html).not.toContain('<link rel="preload" as="image"');

    const json = JSON.parse(await h.getText('/projects/magpie.json')) as {logoHref?: string};
    expect(json.logoHref).toMatch(/^\/projects\/magpie\.svg\?v=[0-9a-f]{8}$/);
  });

  test('serves pre-resolved light and dark SVG logo variants with strict CSP', async () => {
    const json = JSON.parse(await h.getText('/projects/magpie.json')) as {logoHref: string};
    const hash = new URL(json.logoHref, 'https://pkmn.ai').searchParams.get('v')!;

    const lightRes = await h.getRaw(`/projects/magpie.light.svg?v=${hash}`);
    expect(lightRes.status).toBe(200);
    expect(lightRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(lightRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(lightRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    const lightSvg = await lightRes.text();
    expect(lightSvg).not.toContain('prefers-color-scheme');
    expect(lightSvg).not.toContain('#f5f6f8');
    expect(lightSvg).toContain('#121316');

    const darkRes = await h.getRaw(`/projects/magpie.dark.svg?v=${hash}`);
    expect(darkRes.status).toBe(200);
    expect(darkRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(darkRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(darkRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    const darkSvg = await darkRes.text();
    expect(darkSvg).not.toContain('prefers-color-scheme');
    expect(darkSvg).toContain('#f5f6f8');
  });

  test('supports HTTP HEAD requests with matching Content-Length or 304', async () => {
    const getArena = await h.getRaw('/arena.json');
    const etag = getArena.headers.get('etag')!;
    const fullText = await getArena.text();

    const headArena = await h.getRaw('/arena.json', {method: 'HEAD'});
    expect(headArena.status).toBe(200);
    expect(headArena.headers.get('etag')).toBe(etag);
    expect(Number(headArena.headers.get('content-length'))).toBe(Buffer.byteLength(fullText));
    expect(await headArena.text()).toBe('');

    const head304 = await h.getRaw('/arena.json', {
      method: 'HEAD',
      headers: {'If-None-Match': etag},
    });
    expect(head304.status).toBe(304);
  });

  test('supports HTTP HEAD on SSE stream endpoints with empty body', async () => {
    const headStream = await h.getRaw('/api/battles/stream', {method: 'HEAD'});
    expect(headStream.status).toBe(200);
    expect(await headStream.text()).toBe('');
  });
});

describe('empty Arena SSR views', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;
  let h: RenderHarness;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-empty-'));
    tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('renders empty state without writing static files under ladders or projects', async () => {
    await h.getText('/arena/ladders/rby/');
    await h.getText('/projects/foul-play/');
    expect(fs.existsSync(path.join(tmpPublic, 'arena', 'ladders'))).toBe(false);
    expect(fs.existsSync(path.join(tmpPublic, 'projects', 'foul-play'))).toBe(false);
  });

  test('renders /arena hub with upcoming ladder placeholders', async () => {
    const arenaHtml = await h.getText('/arena/');
    expect(arenaHtml).toContain('<h1>Arena</h1>');
    expect(arenaHtml).toContain('href="/arena/rules/"');
    expect(arenaHtml).toContain('href="/arena/battles/"');
    expect(arenaHtml).toContain('href="/arena/ladders/rby/"');
    expect(arenaHtml).toContain('Upcoming');
    expect(arenaHtml).toContain('No tournaments scheduled yet.');
  });

  test('renders upcoming status notice on /arena/ladders/rby/', async () => {
    const rbyLadderHtml = await h.getText('/arena/ladders/rby/');
    expect(rbyLadderHtml).toContain(
      'The RBY ladder is upcoming — accepting initial entries before matchmaking begins.'
    );
    expect(rbyLadderHtml).toMatch(/<section[^>]*id="history"[^>]*class="hide"/);
    expect(rbyLadderHtml).toMatch(/<section[^>]*id="matchups"[^>]*class="hide"/);
  });

  test('renders empty archived status notice on /arena/ladders/:id/', async () => {
    db.setLadderStatus('gen9ou20261109', 'archived', NOW);
    try {
      const svLadderHtml = await h.getText('/arena/ladders/gen9ou20261109/');
      expect(svLadderHtml).toContain('The SV ladder was archived with no completed entries.');
    } finally {
      db.db.prepare(
        "UPDATE ladders SET status = 'upcoming', archived_at = NULL WHERE id = ?"
      ).run('gen9ou20261109');
    }
  });

  test('omits live indicator on archived ladder when another season is live', async () => {
    db.setLadderStatus('gen9ou20261109', 'archived', NOW);
    h.arenaHandle.setLiveState({
      stale: false,
      updatedAt: NOW,
      live: {
        heartbeatSeq: 1,
        matchId: 'gen9ou-0000099',
        ladderId: 'gen9ou20270101',
        slot: 'sv',
        format: 'gen9ou',
        game: 1,
        turn: 4,
        activeSlot: 'p1',
        turnStartedAt: NOW - 2,
        turnBudgetSeconds: 60,
        incrementSeconds: 15,
        p1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 256,
        },
        p2: {
          slug: 'beta',
          name: 'Beta',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 256,
        },
      },
    });
    try {
      const svLadderHtml = await h.getText('/arena/ladders/gen9ou20261109/');
      expect(svLadderHtml).not.toContain('class="ladder-live"');
      expect(svLadderHtml).not.toContain('Alpha vs. Beta');
    } finally {
      h.arenaHandle.setLiveState({stale: false, updatedAt: NOW, live: undefined});
      db.db.prepare(
        "UPDATE ladders SET status = 'upcoming', archived_at = NULL WHERE id = ?"
      ).run('gen9ou20261109');
    }
  });

  test('renders empty active status notice on /arena/ladders/sv/', async () => {
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run('gen9ou20261109');
    try {
      const svLadderHtml = await h.getText('/arena/ladders/sv/');
      expect(svLadderHtml).toContain('No active entries on the SV ladder yet.');
    } finally {
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run('gen9ou20261109');
    }
  });

  test('renders empty standings array on /arena/index.json', async () => {
    const standingsJson = await h.getJson<render.StandingsDocument>('/arena/index.json');
    expect(standingsJson.updatedAt).toBe(NOW);
    expect(Object.keys(standingsJson.ladders)).toEqual(['rby', 'adv', 'sv', 'rand', 'vgc']);
    expect(standingsJson.ladders.rby.standings).toEqual([]);
  });

  test('renders idle live tracker on /arena/battles/', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain('No battle currently running.');
    expect(battlesHtml).toContain('No completed battles yet.');
    expect(battlesHtml).toContain(
      '<link rel="preconnect" href="https://play.pokemonshowdown.com">'
    );
  });
});

describe('populated Arena leaderboard views', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;
  let h: RenderHarness;
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk' +
    '+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );

  beforeAll(async () => {
    matchSeq = 0;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-pop-'));
    tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);

    forceLadderActive(db, 'gen1ou20261109');
    forceLadderActive(db, 'gen3ou20261109');

    const jaxV1 = createVersionAndPassSmoke(db, 'jaxcalibur', '1.0.0', ['gen1ou20261109'], DAY_1);
    const metaAnchor = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    const foulV1 = createVersionAndPassSmoke(
      db, 'foul-play', '1.4.0', ['gen1ou20261109', 'gen3ou20261109'], DAY_1
    );
    db.setLadderAnchor('gen1ou20261109', 'metamon', '1.0.0', DAY_1 + 10);

    for (let i = 0; i < 45; i++) {
      const g1: ratings.GameOutcome = i % 5 === 0 ? 'L' : 'W';
      const g2: ratings.GameOutcome = i % 3 === 0 ? 'L' : 'W';
      const eq1: ratings.GameOutcome = i % 4 === 3 ? 'L' : 'W';
      const eq2: ratings.GameOutcome = i % 4 === 1 ? 'W' : 'L';
      playMatch(db, 'gen1ou20261109', jaxV1, metaAnchor, g1, g2, DAY_1 + 100 + i * 5);
      playMatch(db, 'gen1ou20261109', jaxV1, foulV1, g1, g2, DAY_1 + 400 + i * 5);
      playMatch(db, 'gen1ou20261109', metaAnchor, foulV1, eq1, eq2, DAY_1 + 700 + i * 5);
    }

    db.refundCooldown('metamon', DAY_2);
    const metaV2 = createVersionAndPassSmoke(
      db, 'metamon', '1.2.0', ['gen1ou20261109', 'gen3ou20261109'], DAY_2
    );
    db.refundCooldown('jaxcalibur', DAY_2);
    const jaxV2 = createVersionAndPassSmoke(db, 'jaxcalibur', '1.1.0', ['gen1ou20261109'], DAY_2);
    db.db.prepare(
      "UPDATE ladder_entries SET role = 'retired', retired_at = ? " +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run(DAY_2 + 20, 'gen1ou20261109', jaxV1);

    for (let i = 0; i < 45; i++) {
      const g1: ratings.GameOutcome = i % 5 === 0 ? 'L' : 'W';
      const g2: ratings.GameOutcome = i % 3 === 0 ? 'L' : 'W';
      playMatch(db, 'gen1ou20261109', metaV2, foulV1, g1, g2, DAY_2 + 100 + i * 5);
      playMatch(db, 'gen1ou20261109', metaV2, metaAnchor, g1, g2, DAY_2 + 300 + i * 5);
    }
    for (let i = 0; i < 80; i++) {
      const g1: ratings.GameOutcome = i % 5 === 0 ? 'L' : 'W';
      const g2: ratings.GameOutcome = i % 3 === 0 ? 'L' : 'W';
      playMatch(db, 'gen3ou20261109', metaV2, foulV1, g1, g2, DAY_2 + 500 + i * 5);
    }

    for (let i = 0; i < 45; i++) {
      const g1: ratings.GameOutcome = i % 5 === 0 ? 'L' : 'W';
      const g2: ratings.GameOutcome = i % 3 === 0 ? 'L' : 'W';
      playMatch(db, 'gen1ou20261109', jaxV2, metaV2, g1, g2, DAY_3 + 100 + i * 5);
      playMatch(db, 'gen1ou20261109', jaxV2, foulV1, g1, g2, DAY_3 + 300 + i * 5);
    }

    const athenaV1 = createVersionAndPassSmoke(db, 'athena', '0.9.0', ['gen1ou20261109'], DAY_3);
    for (let i = 0; i < 3; i++) {
      playMatch(db, 'gen1ou20261109', athenaV1, foulV1, 'W', 'W', DAY_3 + 700 + i * 10);
    }

    const avatarsDir = path.join(tmpDir, 'avatars');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(path.join(avatarsDir, 'metamon.png'), png1x1);
    syncTestProjects(db, avatarsDir, DAY_3 + 800);

    const liveDoc: arena.LiveDocument = {
      updatedAt: NOW - 2,
      stale: false,
      live: {
        heartbeatSeq: 142,
        matchId: 'gen1ou-0000000999',
        ladderId: 'gen1ou20261109',
        slot: 'rby',
        format: 'gen1ou',
        game: 2,
        turn: 27,
        activeSlot: 'p2',
        turnStartedAt: NOW - 3,
        turnBudgetSeconds: 135,
        incrementSeconds: 10,
        summaries: [{winnerSlot: 'p1', turns: 31}],
        p1: {
          slug: 'jaxcalibur',
          name: 'Jaxcalibur',
          version: '1.1.0',
          bankSeconds: 150,
          lastTurnMillis: 380,
          meanTurnMillis: 405,
          ram: 1180,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.4.0',
          bankSeconds: 135,
          lastTurnMillis: 520,
          meanTurnMillis: 495,
          ram: 1420,
        },
      },
      recentMatches: db.getRecentMatches(50).map(m => arena.enrichMatchView(tmpPublic, m)),
    };

    h = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      avatarsDir,
      liveDoc,
      now: NOW,
    });
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('renders #1 ladder leaders on the /arena hub', async () => {
    const arenaHubHtml = await h.getText('/arena/');
    expect(arenaHubHtml).toContain('<th>Leader</th>');
    expect(arenaHubHtml).toContain('<th class="num">Entrants</th>');
    expect(arenaHubHtml).toContain('<th class="num">Matches</th>');
    expect(arenaHubHtml).toContain('<th class="num">Last</th>');
    expect(arenaHubHtml).toContain('href="/arena/ladders/rby/"');
    expect(arenaHubHtml).toContain('href="/arena/ladders/adv/"');
    expect(arenaHubHtml).toContain('href="/projects/jaxcalibur/?v=1.1.0#rby"');
    expect(arenaHubHtml).toContain('href="/projects/metamon/?v=1.2.0#adv"');
    expect(arenaHubHtml).toContain('<a href="/arena/battles/" class="live-pill">');
  });

  test('ranks settled entries with LOS-next probabilities while unranking anchors', async () => {
    const lbHtml = await h.getText('/arena/ladders/rby/');
    const standings = await h.getJson<render.StandingsDocument>('/arena/index.json');
    const rbyRows = standings.ladders.rby.standings;
    const rankedRby = rbyRows.filter(r => r.rank !== undefined);

    expect(rankedRby.map(r => r.rank)).toEqual([1, 2, 3]);
    expect(rankedRby.map(r => r.slug)).toEqual(['jaxcalibur', 'metamon', 'foul-play']);
    expect(rankedRby.some(r => r.rankMin === r.rankMax)).toBe(true);
    for (const r of rankedRby) {
      const expectedTitle = r.rankMin! < r.rankMax!
        ? `95% confidence rank range: #${r.rankMin}–#${r.rankMax}`
        : `Guaranteed #${r.rankMin} at 95% confidence`;
      expect(lbHtml).toContain(`<td title="${expectedTitle}"><strong>${r.rank}</strong></td>`);
    }
    expect(rankedRby[0].losNext!).toBeGreaterThan(90);
    expect(rankedRby[1].losNext).toBeDefined();
    expect(rankedRby[2].losNext).toBeUndefined();

    const anchorRow = rbyRows.find(r => r.slug === 'metamon' && r.version === '1.0.0')!;
    expect(anchorRow.isAnchor).toBe(true);
    expect(anchorRow.elo).toBe(1500);
    expect(anchorRow.ci95).toBeGreaterThan(0);
    expect(anchorRow.rank).toBeUndefined();
    expect(lbHtml).toContain(
      '<input id="anchor-elo" class="anchor-elo-input" type="number" inputmode="numeric" ' +
      'min="1000" max="3500" step="1" value="1500" aria-label="Anchor Elo"> ' +
      `<span class="muted">±${anchorRow.ci95}</span>`
    );
  });

  test('renders 95% confidence rank range tooltip when bounds span multiple ranks', async () => {
    const rby = db.getActiveLadderBySlot('rby')!;
    const target = db.getLeaderboardEntries(rby.id).find(e => e.rankCurrent === 2)!;
    const origMin = target.rankMin ?? null;
    const origMax = target.rankMax ?? null;
    db.db.prepare(
      'UPDATE ladder_entries SET rank_min = 2, rank_max = 3 WHERE ladder_id = ? AND version_id = ?'
    ).run(rby.id, target.versionId);
    try {
      const html = await h.getText('/arena/ladders/rby/');
      expect(html).toContain(
        '<td title="95% confidence rank range: #2–#3"><strong>2</strong></td>'
      );
    } finally {
      db.db.prepare(
        'UPDATE ladder_entries SET rank_min = ?, rank_max = ? ' +
        'WHERE ladder_id = ? AND version_id = ?'
      ).run(origMin, origMax, rby.id, target.versionId);
    }
  });

  test('marks provisional entries while hiding retired entries by default', async () => {
    const lbHtml = await h.getText('/arena/ladders/rby/');
    const standings = await h.getJson<render.StandingsDocument>('/arena/index.json');
    const rbyRows = standings.ladders.rby.standings;

    const athenaRow = rbyRows.find(r => r.slug === 'athena');
    expect(athenaRow?.provisional).toBe(true);
    expect(athenaRow?.rank).toBeUndefined();
    expect(athenaRow?.streak).toBe('W3');
    expect(lbHtml).toContain('class="provisional"');

    const retiredRow = rbyRows.find(r => r.slug === 'jaxcalibur' && r.version === '1.0.0');
    expect(retiredRow?.role).toBe('retired');
    expect(lbHtml).toContain('data-retired="true"');
  });

  test('slots higher-Elo provisional entries inline above #1 without official rank', async () => {
    const rby = db.getActiveLadderBySlot('rby')!;
    const entries = db.getLeaderboardEntries(rby.id);
    const athena = entries.find(e => e.agentSlug === 'athena')!;
    const topRanked = entries.find(e => e.rankCurrent === 1)!;
    const origElo = athena.elo;
    db.db.prepare(
      'UPDATE ladder_entries SET elo = ? WHERE ladder_id = ? AND version_id = ?'
    ).run(topRanked.elo + 150, rby.id, athena.versionId);
    try {
      const html = await h.getText('/arena/ladders/rby/');
      const tbody = html.slice(html.indexOf('<tbody'));
      const athenaIdx = tbody.indexOf('Athena');
      const topIdx = tbody.indexOf(topRanked.agentName);
      expect(athenaIdx).toBeGreaterThan(-1);
      expect(topIdx).toBeGreaterThan(athenaIdx);
      const standings = await h.getJson<render.StandingsDocument>('/arena/index.json');
      const rbyRows = standings.ladders.rby.standings;
      expect(rbyRows[0].slug).toBe('athena');
      expect(rbyRows[0].provisional).toBe(true);
      expect(rbyRows[0].rank).toBeUndefined();
      expect(rbyRows[1].slug).toBe(topRanked.agentSlug);
      expect(rbyRows[1].rank).toBe(1);
    } finally {
      db.db.prepare(
        'UPDATE ladder_entries SET elo = ? WHERE ladder_id = ? AND version_id = ?'
      ).run(origElo, rby.id, athena.versionId);
    }
  });

  test('preserves ranked Champion primary status below a higher-Elo provisional Challenger', () => {
    const rby = db.getActiveLadderBySlot('rby')!;
    const ranked = db.getLeaderboardEntries(rby.id).find(e => e.rankCurrent === 1)!;
    const provChallenger: db.LeaderboardEntryView = {
      ...ranked,
      versionId: ranked.versionId + 9999,
      version: '9.9.9',
      role: 'challenger',
      elo: ranked.elo + 120,
      se: 85,
      rankCurrent: undefined,
      rankMin: undefined,
      rankMax: undefined,
      rankedAt: undefined,
    };
    const classified = arena.classifyLadderEntries([provChallenger, ranked], 'active');
    expect(classified[0].isProvisional).toBe(true);
    expect(classified[0].isSecondaryActive).toBe(true);
    expect(classified[0].isRankedPrimary).toBe(false);
    expect(classified[1].isBestActive).toBe(true);
    expect(classified[1].isRankedPrimary).toBe(true);
  });

  test('spaces rating history SVG polyline points proportionally by UTC day', async () => {
    const lbHtml = await h.getText('/arena/ladders/rby/');
    expect(lbHtml).toContain('viewBox="0 0 760 245"');
    expect(lbHtml).toContain('<polygon ');
    expect(lbHtml).toContain('<title>1.1.0</title>');
    const polylines = Array.from(
      lbHtml.matchAll(/<polyline[^>]*points="([^"]+)"/g),
      m => m[1].trim().split(/\s+/).map(pt => Number(pt.split(',')[0]))
    );
    const threePoint = polylines.find(xs => xs.length >= 3);
    expect(threePoint).toBeDefined();
    expect(threePoint![1] - threePoint![0]).toBeGreaterThan((threePoint![2] - threePoint![1]) * 5);
  });

  test('renders filter-responsive head-to-head matchup matrices with version headers', async () => {
    const lbHtml = await h.getText('/arena/ladders/rby/');
    const matchupsMatch = /<section id="matchups">([\s\S]*?)<\/section>/.exec(lbHtml);
    expect(matchupsMatch).not.toBeNull();
    const matchupsHtml = matchupsMatch![1];

    const paneHeaderCount = (mode: string) => {
      const paneRe = new RegExp(
        `data-mode="${mode}"[^>]*>[\\s\\S]*?` +
        '<table class="matrix">\\s*<thead>\\s*<tr>([\\s\\S]*?)<\\/tr>'
      );
      const m = paneRe.exec(matchupsHtml);
      expect(m).not.toBeNull();
      return (m![1].match(/<th\b/g) ?? []).length;
    };

    // Active: 5 active entries (including secondary anchor + provisional) -> 1 corner + 5 cols.
    expect(paneHeaderCount('active')).toBe(6);
    // Best: 4 distinct agents -> 1 corner + 4 cols.
    expect(paneHeaderCount('best')).toBe(5);
    // All: 6 entries (including retired jaxcalibur 1.0.0) -> 1 corner + 6 cols.
    expect(paneHeaderCount('all')).toBe(7);

    // Every column header always renders independent name + version lines; multi-word names wrap.
    expect(matchupsHtml).toContain(
      '<span class="th-name can-wrap">Foul Play</span><span class="th-ver">1.4.0</span>'
    );
    expect(matchupsHtml).toContain(
      '<span class="th-name">Metamon</span><span class="th-ver">1.2.0</span>'
    );
    expect(matchupsHtml).not.toContain('matrix compact');
    expect(lbHtml).toContain('<td class="diag">—</td>');
    expect(lbHtml).toContain('hm-w4');
    expect(lbHtml).toContain('hm-l4');
  });

  test('renders live battle tracker with turn clocks on /arena/battles/', async () => {
    const batHtml = await h.getText('/arena/battles/');
    expect(batHtml).toContain('gen1ou-0000000999');
    expect(batHtml).not.toContain('[Gen 1] OU');
    expect(batHtml).toContain('Game 2 / 2');
    expect(batHtml).not.toContain('PAUSED');
    expect(batHtml).toContain('RUNNING');
    expect(batHtml).toContain('>3s<');
    expect(batHtml).toContain('>132s<');
    expect(batHtml).toContain('8.2%');
    expect(batHtml).toContain('9.9%');
    expect(batHtml).not.toContain('class="picon"');
  });

  test('orders Arena entries ahead of alphabetical entries on /projects/', async () => {
    const projHtml = await h.getText('/projects/');
    expect(projHtml).toContain('data-arena="true"');
    expect(projHtml).toContain('<tt>RBY #1</tt>');
    expect(projHtml).toContain('<tt>RBY</tt>');
    expect(projHtml).not.toContain('(provisional)');
    const posMetamon = projHtml.indexOf('id="Metamon"');
    const posFoulPlay = projHtml.indexOf('id="FoulPlay"');
    const posEevenator = projHtml.indexOf('id="Eevenator"');
    const posAthena = projHtml.indexOf('id="Athena"');
    const posAbra = projHtml.indexOf('id="IHTFPAbra"');
    expect(posMetamon).toBeGreaterThan(0);
    expect(posMetamon).toBeLessThan(posEevenator);
    expect(posFoulPlay).toBeLessThan(posEevenator);
    expect(posAbra).toBeLessThan(posAthena);
  });

  test('serves PNG project avatars on /projects/:slug.png with cache headers', async () => {
    const logoRes = await h.getRaw('/projects/metamon.png');
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get('content-type')).toBe('image/png');
    expect(logoRes.headers.get('cache-control')).toBe('public, max-age=604800');
    expect(Buffer.from(await logoRes.arrayBuffer())).toEqual(png1x1);

    const hash = crypto.createHash('sha256').update(png1x1).digest('hex').slice(0, 8);
    const versionedRes = await h.getRaw(`/projects/metamon.png?v=${hash}`);
    expect(versionedRes.status).toBe(200);
    expect(versionedRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const staleRes = await h.getRaw('/projects/metamon.png?v=deadbeef');
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get('cache-control')).toBe('public, max-age=604800');
  });

  test('renders /projects/:slug statistical profile with version selector', async () => {
    const metaProfileHtml = await h.getText('/projects/metamon/');
    const hash = crypto.createHash('sha256').update(png1x1).digest('hex').slice(0, 8);
    const expectedLogoHref = `/projects/metamon.png?v=${hash}`;
    expect(metaProfileHtml).toContain('id="agent-profile"');
    expect(metaProfileHtml).toContain(
      `<link rel="preload" as="image" href="${expectedLogoHref}" fetchpriority="high">`
    );
    expect(metaProfileHtml).toContain(
      `<img class="project-logo" src="${expectedLogoHref}" alt="Metamon" ` +
      'width="412" height="335" style="--logo-w:412;--logo-h:335" ' +
      'fetchpriority="high" decoding="async">'
    );
    expect(metaProfileHtml).toContain('UT-Austin-RPL/metamon');
    expect(metaProfileHtml).toContain('id="ver-picker" class="ver-picker"');
    expect(metaProfileHtml).toContain('id="ver-select"');
    expect(metaProfileHtml).toContain('1.2.0 (active)');
    expect(metaProfileHtml).toContain('1.0.0 (active)');
    expect(metaProfileHtml).toMatch(/1\.0\.0 \(1500 ±[1-9]\d*\)/);
    expect(metaProfileHtml).toMatch(
      /<td class="num">1500 <span class="muted">±[1-9]\d*<\/span><\/td>/
    );
    expect(metaProfileHtml).toContain('class="h2h-table"');
    expect(metaProfileHtml).toContain('data-col="0" data-type="str">Opponent</th>');
    expect(metaProfileHtml).toMatch(
      /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
    );
    expect(bundleClient('client-profile')).toContain('Shared Opponent');
    expect(metaProfileHtml).toContain('Top 1');
    expect(metaProfileHtml).toContain(
      '<link rel="preconnect" href="https://play.pokemonshowdown.com">'
    );

    const athenaProfileHtml = await h.getText('/projects/athena/');
    expect(athenaProfileHtml).toContain('class="table-wrap reign hide"');
    expect(athenaProfileHtml).toContain('id="ver-picker" class="ver-picker hide"');
  });

  test('renders career peak tooltips across all-versions or single-version views', async () => {
    const foulProfileHtml = await h.getText('/projects/foul-play/');
    expect(foulProfileHtml).toContain('Best rank #1 achieved on ');
    expect(foulProfileHtml).toContain('Peak Elo achieved on ');
    expect(foulProfileHtml).toContain('Peak GXE achieved on ');
    // Peak Elo cell renders the date inline (not a <code> version tag).
    const peakTbody = /<tbody id="peak-tbody">([\s\S]*?)<\/tbody>/.exec(foulProfileHtml)?.[1] ?? '';
    expect(peakTbody).not.toContain('<code>');
    // Single-version dynamic stats omit the `on <version>` suffix in their Peak Elo tooltip.
    expect(foulProfileHtml).toContain('Peak Elo achieved {0:date}');
  });

  test('renders active or retired version tenure tooltips on project profiles', async () => {
    const foulProfileHtml = await h.getText('/projects/foul-play/');
    expect(foulProfileHtml).toContain('Entered ladder ');
    expect(foulProfileHtml).toContain('d on ladder');

    const jaxProfileHtml = await h.getText('/projects/jaxcalibur/');
    expect(jaxProfileHtml).toContain('Entered ladder ');
    expect(jaxProfileHtml).toContain('Retired ');
    expect(jaxProfileHtml).toContain('d on ladder');
  });

  test('exposes maxEloVersion in /projects/:slug.json career stats', async () => {
    const foulJson = await h.getJson<{
      ladders: Array<{
        slot: string;
        stats?: {maxEloVersion?: string};
      }>;
    }>('/projects/foul-play.json');
    const rby = foulJson.ladders.find(l => l.slot === 'rby')!;
    expect(rby.stats?.maxEloVersion).toBe('1.4.0');
  });

  test('gates profile Best Matchup or Nemesis callouts on at least 10 matches', async () => {
    const foulProfileHtml = await h.getText('/projects/foul-play/');
    expect(foulProfileHtml).not.toMatch(/Athena[\s\S]{0,80}Nemesis/);
    expect(foulProfileHtml).toContain('Page 1 of 8 (183 matches)');
    expect(foulProfileHtml).not.toContain('Page 1 of 4 (80 matches)');
    expect((foulProfileHtml.match(/class="battle-row" data-ver=/g) ?? [])).toHaveLength(25);

    const advPane = await h.getJson<{
      ladderKey: string;
      matchesPaneHtml: string;
    }>('/projects/foul-play/ladders/adv.json');
    expect(advPane.ladderKey).toBe('adv');
    expect(advPane.matchesPaneHtml).toContain('Page 1 of 4 (80 matches)');
    expect((advPane.matchesPaneHtml.match(/class="battle-row"/g) ?? [])).toHaveLength(25);

    const page8 = await h.getJson<{
      total: number;
      page: number;
      matches: Array<{id: string}>;
    }>('/api/battles.json?ladder=gen1ou20261109&agent=foul-play&page=8&limit=25');
    expect(page8.total).toBe(183);
    expect(page8.page).toBe(8);
    expect(page8.matches).toHaveLength(8);

    const metaV120 = await h.getJson<{
      total: number;
      agentVersion?: string;
      matches: Array<{p1: {slug: string; version: string}; p2: {slug: string; version: string}}>;
    }>('/api/battles.json?ladder=gen1ou20261109&agent=metamon&version=1.2.0&limit=25');
    expect(metaV120.agentVersion).toBe('1.2.0');
    expect(metaV120.total).toBe(135);
    for (const m of metaV120.matches) {
      expect(
        (m.p1.slug === 'metamon' && m.p1.version === '1.2.0') ||
        (m.p2.slug === 'metamon' && m.p2.version === '1.2.0')
      ).toBe(true);
    }
  });

  test('serves lazy profile ladder payload with ETag revalidation', async () => {
    const first = await h.getRaw('/projects/foul-play/ladders/adv.json');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-cache');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const payload = await first.json() as {
      ladderKey: string;
      clientData: {ladderId: string};
      versionsPaneHtml: string;
      matchupsPaneHtml: string;
      matchesPaneHtml: string;
    };
    expect(payload.ladderKey).toBe('adv');
    expect(payload.clientData.ladderId).toBe('gen3ou20261109');
    expect(payload.versionsPaneHtml).toContain('data-ladder="adv"');
    expect(payload.matchupsPaneHtml).toContain('data-ladder="adv"');
    expect(payload.matchesPaneHtml).toContain('data-ladder="adv"');

    const second = await h.getRaw('/projects/foul-play/ladders/adv.json', {
      headers: {'if-none-match': etag!},
    });
    expect(second.status).toBe(304);

    expect((await h.getRaw('/projects/foul-play/ladders/nonexistent.json')).status).toBe(404);
    expect((await h.getRaw('/projects/no-such-agent/ladders/rby.json')).status).toBe(404);
    expect((await h.getRaw('/projects/foul-play/ladders/adv')).status).toBe(404);
  });

  test('renders profile pages for Pending projects without ladder entries', async () => {
    const tmProfileHtml = await h.getText('/projects/technical-machine/');
    expect(tmProfileHtml).toContain('davidstone/technical-machine');
    expect(tmProfileHtml).toContain('No <a href="/arena/">Arena</a> ladder entries yet.');
  });

  test('redirects non-Arena project slugs to /projects/#<id>', async () => {
    const res = await h.getRaw('/projects/eevenator', {redirect: 'manual'});
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/projects/#eevenator');
  });

  test('emits /llms.txt and links to it without a trailing slash on /arena/rules/', () => {
    const llmsTxt = fs.readFileSync(path.join(tmpPublic, 'llms.txt'), 'utf8');
    expect(llmsTxt).toContain('# pkmn.ai');

    const rulesHtml = fs.readFileSync(path.join(tmpPublic, 'arena', 'rules', 'index.html'), 'utf8');
    expect(rulesHtml).toContain('href="/llms.txt"');
    expect(rulesHtml).not.toContain('href="/llms.txt/"');
  });
});

describe('project de-registration', () => {
  test('demotes removed Arena projects to /projects/#<id> redirects', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-dereg-'));
    const tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    const db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const withoutAthena = TEST_PROJECTS_YAML.replace(/- name: Athena[\s\S]*?40001\n/, '');
      db.syncProjectsFromYaml(withoutAthena, path.join(tmpDir, 'avatars'), NOW + 5);
      const athenaAfter = await h.getRaw('/projects/athena', {redirect: 'manual'});
      expect(athenaAfter.status).toBe(302);
      expect(athenaAfter.headers.get('location')).toBe('/projects/#athena');
      expect((await h.getRaw('/projects/athena.json')).status).toBe(404);
    } finally {
      await h.close();
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('renders CPU utilization with protocol faults on project profiles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-cpu-'));
    const tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    const db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    forceLadderActive(db, 'gen1ou20261109');
    const meta = db.getAgentBySlug('metamon')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const sha = 'a'.repeat(64);
    const v1 = db.createSubmission({
      agentId: meta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/meta-1.0.0.tar.gz',
      sha256: sha,
      ladderIds: ['gen1ou20261109'],
      now: DAY_1,
    });
    const v2 = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/fp-1.0.0.tar.gz',
      sha256: sha,
      ladderIds: ['gen1ou20261109'],
      now: DAY_1,
    });
    db.applySubmissionStatus({
      versionId: v1.id,
      smokeStatus: 'passed',
      diagnostics: [{
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        turns: 10,
        endReason: 'win',
        durationMillis: 1500,
        battleLog: '|turn|1\n|ai|p1|{"win":0.5}\n|win|Metamon',
        infoStatus: 'full',
      }],
      now: DAY_1 + 10,
    });
    db.applySubmissionStatus({
      versionId: v2.id,
      smokeStatus: 'passed',
      diagnostics: [{
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        turns: 10,
        endReason: 'win',
        durationMillis: 1500,
        battleLog: '|turn|1\n|win|Foul Play',
        infoStatus: 'none',
      }],
      now: DAY_1 + 10,
    });
    db.recordCompletedMatch({
      match: {
        id: 'gen1ou-0000001',
        ladderId: 'gen1ou20261109',
        p1VersionId: v1.id,
        p2VersionId: v2.id,
        seed: '1,2,3,4',
        category: 'LW',
        games: [
          {
            outcome: 'L',
            turns: 5,
            endReason: 'invalid-choice',
            p1: {
              peakRam: 512, bankSeconds: 100, meanTurnMillis: 50,
              cpuCores: 6.1, gpuPercent: 92.1,
            },
            p2: {
              peakRam: 256, bankSeconds: 120, meanTurnMillis: 40,
              cpuCores: 1.1,
            },
          },
          {
            outcome: 'W',
            turns: 25,
            endReason: 'win',
            p1: {
              peakRam: 768, bankSeconds: 110, meanTurnMillis: 60,
              cpuCores: 6.7, gpuPercent: 94.7,
            },
            p2: {
              peakRam: 300, bankSeconds: 130, meanTurnMillis: 45,
              cpuCores: 1.3,
            },
          },
        ],
        p1Errors: {
          invalidCantMove: 2,
          invalidCantSwitch: 1,
          invalidTarget: 0,
          invalidOther: 0,
          unavailableChoices: 4,
        },
        completedAt: DAY_1 + 100,
      },
    });
    db.db.prepare(
      'UPDATE ladder_entries SET rank_current = 1, matches = 10, se = 40, ranked_at = ? ' +
      'WHERE version_id = ?'
    ).run(DAY_1 + 100, v1.id);
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/projects/metamon/');
      expect(html).toContain('>CPU<');
      expect(html).toContain('>GPU<');
      expect(html).not.toContain('>Faults<');
      expect(html).toContain('6.4 CPU');
      expect(html).toContain('93% GPU');
      expect(html).toContain('>6.4<');
      expect(html).toContain('>93%<');
      expect(html).not.toContain('6.4c');
      expect(html).toContain('>Game Faults<');
      expect(html).toContain('>Protocol Errors<');
      expect(html).toContain('>Invalid choice<');
      expect(html).not.toContain('>Invalid-choice forfeits<');
      expect(html).toContain('>Can&#39;t move<');
      expect(html).toContain('>Unavailable choices<');
      expect(html).toContain('class="info-dot full yes"');
      expect(html).not.toContain('class="info-dot none muted"');
      expect(html).toContain('6.1 CPU');
      expect(html).toContain('6.7 CPU');
      expect(html).toContain('92% GPU');
      expect(html).toContain('95% GPU');

      const fpHtml = await h.getText('/projects/foul-play/');
      expect(fpHtml).not.toContain('>GPU<');
      expect(fpHtml).toContain('class="info-dot none muted"');
      expect(fpHtml).not.toContain('class="info-dot full yes"');

      const ladderHtml = await h.getText('/arena/ladders/rby/');
      expect(ladderHtml).not.toContain('class="info-dot');

      const hubHtml = await h.getText('/arena/');
      expect(hubHtml).not.toContain('class="info-dot');

      h.arenaHandle.setLiveState({
        stale: false,
        updatedAt: NOW,
        live: {
          heartbeatSeq: 1,
          matchId: 'gen1ou-0000002',
          ladderId: 'gen1ou20261109',
          slot: 'rby',
          format: 'gen1ou',
          game: 2,
          turn: 12,
          activeSlot: 'p1',
          turnStartedAt: NOW - 2,
          turnBudgetSeconds: 60,
          incrementSeconds: 10,
          summaries: [{
            winnerSlot: 'p1',
            turns: 20,
            endReason: 'win',
            p1: {
              bankSeconds: 110,
              meanTurnMillis: 55,
              ram: 512,
              cpuCores: 3.1,
              gpuPercent: 91,
            },
            p2: {bankSeconds: 120, meanTurnMillis: 42, ram: 256, cpuCores: 1.4},
          }],
          p1: {
            slug: 'metamon',
            name: 'Metamon',
            version: '1.0.0',
            bankSeconds: 105,
            lastTurnMillis: 48,
            meanTurnMillis: 50,
            ram: 600,
            cpuCores: 2.9,
            gpuPercent: 90,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 115,
            lastTurnMillis: 40,
            meanTurnMillis: 42,
            ram: 280,
            cpuCores: 1.5,
          },
        },
      });
      const battlesHtml = await h.getText('/arena/battles/');
      expect(battlesHtml).toContain('2.9 CPU');
      expect(battlesHtml).toContain('90% GPU');
      expect(battlesHtml).toContain('3.1 CPU');
      expect(battlesHtml).toContain('91% GPU');
      expect(battlesHtml).toContain('6.1 CPU');
      expect(battlesHtml).toContain('92% GPU');
      expect(battlesHtml).toContain('93%/0% GPU');
      expect(battlesHtml).not.toContain('class="info-dot');

      const json = await h.getJson<{
        ladders: Array<{
          versions: Array<{
            meanCpuCores?: number;
            meanGpuPercent?: number;
            faults: {
              invalidChoices: number;
              invalidCantMove: number;
              invalidCantSwitch: number;
              unavailableChoices: number;
            };
          }>;
        }>;
      }>('/projects/metamon.json');
      expect(json.ladders[0].versions[0].meanCpuCores).toBe(6.4);
      expect(json.ladders[0].versions[0].meanGpuPercent).toBe(93.4);
      expect(json.ladders[0].versions[0].faults.invalidChoices).toBe(1);
      expect(json.ladders[0].versions[0].faults.invalidCantMove).toBe(2);
      expect(json.ladders[0].versions[0].faults.invalidCantSwitch).toBe(1);
      expect(json.ladders[0].versions[0].faults.unavailableChoices).toBe(4);
    } finally {
      await h.close();
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

describe('tournament SSR views', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;
  let h: RenderHarness;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-tour-'));
    tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    forceLadderActive(db, 'gen9ou20261109');

    const vMeta = createVersionAndPassSmoke(db, 'metamon', '1.3.0', ['gen9ou20261109'], DAY_1);
    const vFoul = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen9ou20261109'], DAY_1);
    const vJax = createVersionAndPassSmoke(db, 'jaxcalibur', '2.1.0', ['gen9ou20261109'], DAY_1);

    const agentMeta = db.getAgentBySlug('metamon')!;
    const agentFoul = db.getAgentBySlug('foul-play')!;
    const agentJax = db.getAgentBySlug('jaxcalibur')!;

    db.upsertTournament({
      id: '2',
      name: 'Autumn ’26 — [Gen 9] OU (BYOT)',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 50,
      parallelTables: 4,
      hardware: 'Isolated GCP g2-custom-24-49152 VMs (1× NVIDIA L4 24GB)',
      status: 'running',
      startsAt: DAY_2,
    });
    db.upsertTournament({
      id: '1',
      name: 'Spring ’26 — [Gen 1] OU',
      format: 'gen1ou',
      version: '0.11.0',
      gamesPerMatchup: 50,
      parallelTables: 2,
      hardware: 'Isolated GCP c3-standard-22 VMs',
      status: 'completed',
      startsAt: DAY_1,
      completedAt: DAY_1 + 86400,
    });
    db.upsertTournament({
      id: '3',
      name: 'Summer ’26 — VGC Reg M-D (Scheduled)',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      gamesPerMatchup: 8,
      parallelTables: 2,
      hardware: 'GCP L4 Spot · 24 vCPU · 48 GB RAM',
      status: 'scheduled',
      startsAt: NOW + 14 * 86400,
    });

    db.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: agentJax.id,
      versionId: vJax,
      seed: 1,
      points: 72.0,
      sonnebornBerger: 2400,
      gameWins: 70,
      gameLosses: 26,
      gameTies: 4,
      elo: 1740,
      se: 15,
      finalRank: 1,
    });
    db.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: agentMeta.id,
      versionId: vMeta,
      seed: 2,
      points: 55.0,
      sonnebornBerger: 1800,
      gameWins: 54,
      gameLosses: 44,
      gameTies: 2,
      elo: 1650,
      se: 15,
      finalRank: 2,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: agentMeta.id,
      versionId: vMeta,
      seed: 1,
      points: 65.5,
      sonnebornBerger: 2150,
      gameWins: 64,
      gameLosses: 33,
      gameTies: 3,
      elo: 1710,
      se: 16,
      finalRank: 1,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: agentFoul.id,
      versionId: vFoul,
      seed: 2,
      points: 54.0,
      sonnebornBerger: 1820,
      gameWins: 52,
      gameLosses: 44,
      gameTies: 4,
      elo: 1645,
      se: 16,
      finalRank: 2,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: agentJax.id,
      versionId: vJax,
      seed: 3,
      points: 30.5,
      sonnebornBerger: 980,
      gameWins: 30,
      gameLosses: 69,
      gameTies: 1,
      elo: 1490,
      se: 18,
      finalRank: 3,
    });

    const teamA = [
      '|Dragapult|Choice Specs',
      '|Great Tusk|Booster Energy',
      '|Gholdengo|Air Balloon',
      '|Kingambit|Leftovers',
      '|Glimmora|Focus Sash',
      '|Ogerpon-Wellspring|Wellspring Mask',
    ].join(']');
    const teamB = [
      '|Ting-Lu|Leftovers',
      '|Zamazenta|Heavy-Duty Boots',
      '|Slowking-Galar|Heavy-Duty Boots',
      '|Raging Bolt|Booster Energy',
      '|Darkrai|Focus Sash',
      '|Corviknight|Rocky Helmet',
    ].join(']');

    db.upsertTournamentGame({
      id: 'gen9ou-0000000101',
      tournamentId: '2',
      stage: 'Round Robin',
      cycle: 1,
      matchupGame: 1,
      status: 'completed',
      outcome: 'W',
      p1: {versionId: vMeta, team: teamA},
      p2: {versionId: vFoul, team: teamB},
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,101',
          outcome: 'W',
          turns: 34,
          endReason: 'normal',
          p1: {bankSeconds: 145, meanTurnMillis: 260, peakRam: 4096},
          p2: {bankSeconds: 112, meanTurnMillis: 310, peakRam: 2048},
        },
      ],
      completedAt: DAY_3,
    });
    db.upsertTournamentGame({
      id: 'gen9ou-0000000102',
      tournamentId: '2',
      stage: 'Round Robin',
      cycle: 2,
      matchupGame: 1,
      status: 'completed',
      outcome: 'T',
      p1: {versionId: vMeta, team: teamA},
      p2: {versionId: vJax, team: '|Pikachu|Light Ball'},
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,102',
          outcome: 'T',
          turns: 100,
          endReason: 'tie-100-turns',
          p1: {bankSeconds: 90},
          p2: {bankSeconds: 80},
        },
      ],
      completedAt: DAY_3 + 60,
    });
    db.upsertTournamentGame({
      id: 'gen9ou-0000000201',
      tournamentId: '2',
      stage: 'Superfinal',
      cycle: 1,
      matchupGame: 63,
      status: 'completed',
      outcome: 'L',
      p1: {versionId: vFoul, team: teamB},
      p2: {versionId: vMeta, team: teamA},
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,201',
          outcome: 'L',
          turns: 29,
          endReason: 'normal',
          p1: {bankSeconds: 115},
          p2: {bankSeconds: 150},
        },
      ],
      completedAt: DAY_3 + 120,
    });

    const lines = [
      '|gametype|singles',
      '|player|p1|Metamon|1',
      '|player|p2|Foul Play|2',
      '|gen|9',
      '|tier|[Gen 9] OU',
      '|start',
      '|switch|p1a: Kingambit|Kingambit, M|100/100',
      '|switch|p2a: Zamazenta|Zamazenta|100/100',
      '|turn|22',
    ];
    const broadcast: tournaments.LiveBroadcast = {
      tournamentId: '2',
      tables: [
        {
          table: 1,
          label: 'Table 1 (Superfinal)',
          stage: 'Superfinal',
          matchupGame: 64,
          p1: {
            slug: 'metamon',
            name: 'Metamon',
            version: '1.3.0',
            bankSeconds: 145,
            thinking: false,
            incrementSeconds: 10,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.4.0',
            bankSeconds: 112,
            thinking: true,
            incrementSeconds: 10,
          },
          lines,
        },
        {table: 2, label: 'Table 2', idle: true},
      ],
      seriesLeftHtml: '<strong>Superfinal</strong> · Game 64 / 100',
      seriesRightHtml:
        '<strong>Metamon</strong> <strong>35.5</strong> — <strong>27.5</strong> ' +
        '<strong>Foul Play</strong> <span class="muted">(+65 Elo)</span>',
      p1: {name: 'Metamon', bankSeconds: 145, thinking: false, incrementSeconds: 10},
      p2: {name: 'Foul Play', bankSeconds: 112, thinking: true, incrementSeconds: 10},
      lines,
    };

    const tmpStatic = path.join(tmpDir, 'static');
    fs.mkdirSync(tmpStatic, {recursive: true});
    for (const file of ['projects.dj', 'projects.yml', 'projects.bib', 'arena.dj']) {
      fs.copyFileSync(root('static', file), path.join(tmpStatic, file));
    }
    fs.symlinkSync(root('static', 'style'), path.join(tmpStatic, 'style'));
    fs.symlinkSync(root('tools', 'scenarios', 'tours'), path.join(tmpStatic, 'tours'));

    h = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      staticDir: tmpStatic,
      tournamentBroadcast: broadcast,
      now: NOW,
      withViewer: true,
    });
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('renders Showdown replay viewer shell at /arena/viewer/', () => {
    const viewerHtml = fs.readFileSync(
      path.join(tmpPublic, 'arena', 'viewer', 'index.html'),
      'utf8'
    );
    expect(viewerHtml).toContain('.trainersprite');
    expect(viewerHtml).toContain('play.pokemonshowdown.com');
    expect(viewerHtml).toContain('showPokemonTooltip');
    expect(viewerHtml).toContain('setViewpoint');
    expect(viewerHtml).toContain('data-randbats=');
    expect(viewerHtml).toContain('class="icon-play"');
    expect(viewerHtml).toContain('class="icon-pause"');
    expect(viewerHtml).toContain('id="toggle" aria-label="Play" title="Play" data-playing="false"');
    expect(viewerHtml).toContain('class="icon-muted"');
    expect(viewerHtml).toContain('class="icon-sound"');
    expect(viewerHtml).toContain('id="sound" aria-label="Sound" aria-pressed="false"');
    expect(viewerHtml).not.toMatch(/&#9208;|&#9654;|[\u23f8\u25b6\u25c0]/);

    const metaMatch =
      /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(viewerHtml);
    expect(metaMatch).not.toBeNull();
    const metaCsp = metaMatch![1].replace(/&#39;/g, "'");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(viewerHtml);
    expect(scriptMatch).not.toBeNull();
    const expectedHash =
      `'sha256-${crypto.createHash('sha256').update(scriptMatch![1], 'utf8').digest('base64')}'`;
    expect(metaCsp).toContain(`script-src ${expectedHash} https://play.pokemonshowdown.com`);
    expect(metaCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(metaCsp).toContain("base-uri 'none'");
    expect(metaCsp).toContain("form-action 'none'");
    expect(metaCsp).not.toContain('frame-ancestors');
    expect(metaCsp).not.toContain('sandbox');
    expect(viewerHtml).toContain('<link rel="preconnect" href="https://play.pokemonshowdown.com">');
    expect(viewerHtml).toContain('tooltip-section');
    expect(viewerHtml).toContain('.randbats-tooltip');
    expect(viewerHtml).not.toContain('pkmn.github.io');
    expect(viewerHtml).not.toContain('data.pkmn.cc');

    const bundledRandbatsPath = path.join(
      tmpPublic,
      'arena',
      'viewer',
      'randbats',
      'gen9randombattle.json'
    );
    expect(fs.existsSync(bundledRandbatsPath)).toBe(true);
    const bundledRandbats = fs.readFileSync(bundledRandbatsPath, 'utf8');
    const sourceRandbats = fs.readFileSync(
      root('static', 'randbats', 'gen9randombattle.json'),
      'utf8'
    );
    expect(bundledRandbats).toBe(sourceRandbats);
    const parsedRandbats = JSON.parse(bundledRandbats) as Record<string, {level?: number}>;
    expect(parsedRandbats.Milotic?.level).toBe(83);
    expect(parsedRandbats.Corviknight?.level).toBe(80);
  });

  test('bundles randbats tooltip stats for every random ladder in config/ladders.yml', () => {
    const ladders = parseLaddersYaml(fs.readFileSync(root('config', 'ladders.yml'), 'utf8'));
    const randomLadders = ladders.filter(l => l.team === 'random');
    expect(randomLadders.length).toBeGreaterThan(0);
    for (const ladder of randomLadders) {
      const file = root('static', 'randbats', `${ladder.format}.json`);
      expect(fs.existsSync(file)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      expect(Object.keys(parsed).length).toBeGreaterThan(50);
    }
  });

  test('renders ongoing or completed tournament summaries on /arena/', async () => {
    const arenaHubHtml = await h.getText('/arena/');
    expect(arenaHubHtml).toContain('href="/arena/tournaments/2/"');
    expect(arenaHubHtml).toContain('href="/arena/tournaments/1/"');
    expect(arenaHubHtml).toContain('href="/arena/tournaments/3/"');
    expect(arenaHubHtml).toContain('class="live-pill"');
    expect(arenaHubHtml).toContain('LIVE');
    expect(arenaHubHtml).toContain('href="/projects/jaxcalibur/?v=2.1.0#rby"');
    expect(arenaHubHtml).toContain('<td class="muted">-</td>');
    expect(arenaHubHtml).not.toContain('rel="preconnect"');
  });

  test('renders tournament pages with event switcher or per-event rules', async () => {
    const tourney2Html = await h.getText('/arena/tournaments/2/');
    const tourney1Html = await h.getText('/arena/tournaments/1/');
    const tourney3Html = await h.getText('/arena/tournaments/3/');
    expect(tourney2Html).toContain('id="event-select"');
    expect(tourney2Html).toContain('value="/arena/tournaments/1/"');
    expect(tourney1Html).toMatch(/<section[^>]*id="live"[^>]*class="hide"/);
    expect(tourney1Html).toContain('Tournament #1');
    expect(tourney2Html).toContain('Tournament #2');
    expect(tourney3Html).toContain('Tournament #3');
  });

  test('renders real Tournament #1 rules from static/tours/1.dj', async () => {
    const prodHarness = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      now: NOW,
    });
    try {
      const html = await prodHarness.getText('/arena/tournaments/1/');
      expect(html).toContain('<section class="tour-rules">');
      expect(html).toContain('Tournament #1');
      expect(html).toContain('Reg M-D');
      expect(html).toContain('/utm');
      expect(html).toContain('/arena/tournaments/1/llms.txt');
      expect(html).toContain('<details><summary>');
      expect(html).toContain('<div class="table-wrap"><table>');
      expect(html).toContain('<th style="text-align: center;">Entrants (<code>N</code>)</th>');
      expect(html).not.toContain(':—:');
      expect(html).not.toContain(':---:');
    } finally {
      await prodHarness.close();
    }
  });

  test('serves /arena/tournaments/1/llms.txt as plain text', async () => {
    const prodHarness = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      now: NOW,
    });
    try {
      const llmsRes = await prodHarness.getRaw('/arena/tournaments/1/llms.txt');
      expect(llmsRes.status).toBe(200);
      expect(llmsRes.headers.get('content-type')).toContain('text/plain');
      const llmsBody = await llmsRes.text();
      expect(llmsBody).toContain('gen9championsvgc2026regmdbo3');
      expect(llmsBody).toContain('pkmn-tourney-base');
    } finally {
      await prodHarness.close();
    }
  });

  test('returns 404 for missing /arena/tournaments/:id/llms.txt', async () => {
    const prodHarness = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      now: NOW,
    });
    try {
      const missingLlms = await prodHarness.getRaw('/arena/tournaments/999/llms.txt');
      expect(missingLlms.status).toBe(404);
    } finally {
      await prodHarness.close();
    }
  });

  test('rejects invalid tournament IDs on /arena/tournaments/:id/llms.txt with 404', async () => {
    const prodHarness = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      now: NOW,
    });
    try {
      const badLlms = await prodHarness.getRaw('/arena/tournaments/1.bad/llms.txt');
      expect(badLlms.status).toBe(404);
    } finally {
      await prodHarness.close();
    }
  });

  test('renders configured First-to-N Superfinal target with maxEntrants cap in meta header',
    async () => {
      db.upsertTournament({
        id: 'sf20',
        name: 'Tournament #1: VGC 2026 Reg M-D OTS (Bo3)',
        format: 'gen9championsvgc2026regmd',
        version: '0.11.0',
        rulesJson: JSON.stringify(['Open Team Sheets', 'Best-of-3']),
        gamesPerMatchup: 4,
        batchSize: 4,
        superfinalPoints: 20,
        maxEntrants: 20,
        parallelTables: 6,
        hardware: 'GCP L4 Spot',
        status: 'scheduled',
        startsAt: NOW + 14 * 86400,
      });
      const sf20Html = await h.getText('/arena/tournaments/sf20/');
      expect(sf20Html).toContain('0<span class="tour-meta-cap"> / 20 cap</span>');
      expect(sf20Html).toContain('Round-Robin + First-to-20 Superfinal');
      expect(sf20Html).not.toContain('100-match Superfinal');
    });

  test('omits Superfinal label in meta header when superfinalPoints is 0', async () => {
    db.upsertTournament({
      id: 'sf0',
      name: 'Tournament #9: No Superfinal',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 8,
      superfinalPoints: 0,
      parallelTables: 2,
      hardware: 'GCP L4 Spot',
      status: 'scheduled',
      startsAt: NOW + 21 * 86400,
    });
    const sf0Html = await h.getText('/arena/tournaments/sf0/');
    const sf0Meta = /<div class="tour-meta">[\s\S]*?<\/div>\s*<\/div>/.exec(sf0Html)?.[0] ?? '';
    expect(sf0Meta).not.toContain('Superfinal');
  });

  test('renders multi-table live clocks with sandboxed viewer iframe', async () => {
    const tourney2Html = await h.getText('/arena/tournaments/2/');
    expect(tourney2Html).toContain('class="clock-bar"');
    expect(tourney2Html).toContain('<span>P1 <strong id="clock-name-p1">');
    expect(tourney2Html).toContain('<span>P2 <strong id="clock-name-p2">');
    expect(tourney2Html).not.toContain('<span>p1 <strong id="clock-name-p1">');
    expect(tourney2Html).not.toContain('<span>p2 <strong id="clock-name-p2">');
    expect(tourney2Html).toContain('02:25');
    expect(tourney2Html).toContain('01:52');
    expect(tourney2Html).toContain('class="clock-pill committed" id="clock-pill-p1"');
    expect(tourney2Html).toContain('(choice committed, waiting for opponent)');
    expect(tourney2Html).toContain('class="clock-pill thinking" id="clock-pill-p2"');
    expect(tourney2Html).toContain('(currently thinking)');
    expect(tourney2Html).not.toContain('clock-sub');
    expect(tourney2Html).toContain('src="/arena/viewer/"');
    expect(tourney2Html).toContain('sandbox="allow-scripts"');
    expect(tourney2Html).not.toContain('allow-same-origin');
    expect(tourney2Html).toContain('data-live-table="1"');
    expect(tourney2Html).toContain(
      '<link rel="preconnect" href="https://play.pokemonshowdown.com">'
    );
  });

  test('renders simultaneous thinking clocks on live tournament pages', async () => {
    const prev = h.arenaHandle.getTournamentBroadcast('2');
    try {
      const next = structuredClone(prev!);
      next.tables[0].p1!.thinking = true;
      next.tables[0].p2!.thinking = true;
      next.p1.thinking = true;
      next.p2.thinking = true;
      h.arenaHandle.setTournamentBroadcast(next);

      const html = await h.getText('/arena/tournaments/2/');
      expect(html).toContain('class="clock-pill thinking" id="clock-pill-p1"');
      expect(html).toContain('class="clock-pill thinking" id="clock-pill-p2"');
      expect(html).not.toContain('class="clock-pill committed"');
      expect(html).not.toContain('clock-sub');
    } finally {
      h.arenaHandle.setTournamentBroadcast(prev, '2');
    }
  });

  test('renders turn increment tooltip on non-thinking completed table clocks', async () => {
    const prev = h.arenaHandle.getTournamentBroadcast('2');
    try {
      const next = structuredClone(prev!);
      next.tables[0].live = false;
      next.tables[0].p1!.thinking = false;
      next.tables[0].p2!.thinking = false;
      next.live = false;
      next.p1.thinking = false;
      next.p2.thinking = false;
      h.arenaHandle.setTournamentBroadcast(next);

      const html = await h.getText('/arena/tournaments/2/');
      expect(html).toContain('id="clock-pill-p1" title="145s remaining in 150s bank (+10s/turn)"');
      expect(html).toContain('id="clock-pill-p2" title="112s remaining in 150s bank (+10s/turn)"');
      expect(html).not.toContain('class="clock-pill committed"');
      expect(html).not.toContain('clock-sub');
    } finally {
      h.arenaHandle.setTournamentBroadcast(prev, '2');
    }
  });

  test('renders VGC Your Time clock metadata on tournament pages', async () => {
    const html = await h.getText('/arena/tournaments/3/');
    expect(html).toContain('420s Your Time (90s Team Preview, 55s Move Time)');
  });

  test('renders Superfinal badges with team minisprites in tournament games', async () => {
    const tourney2Html = await h.getText('/arena/tournaments/2/');
    expect(tourney2Html).toContain('<span class="muted">SF</span>');
    expect(tourney2Html).toContain('<code title="gen9ou-0000000201">SF63</code>');
    expect(tourney2Html).toContain('<code title="gen9ou-0000000101">RR1</code>');
    expect(tourney2Html).toContain('data-detail-for="gen9ou-0000000201"');
    expect(tourney2Html).toContain('29 turns');
    expect(tourney2Html).toContain('RAM 4,096 MiB');
    expect(tourney2Html).toContain('½–½');
    expect(tourney2Html).toContain('aria-label="Dragapult"');
    expect(tourney2Html).toContain('aria-label="Pikachu"');
    expect(tourney2Html).toContain('class="picon"');
  });

  test('omits static rules prose from /arena/tournaments/:id/index.json', async () => {
    const tourney2Json = await h.getJson<{
      id: string;
      standings: Array<{slug: string; sonnebornBerger: number}>;
    }>('/arena/tournaments/2/index.json');
    expect(tourney2Json.id).toBe('2');
    expect(tourney2Json).not.toHaveProperty('rulesHtml');
    expect(tourney2Json.standings[0].slug).toBe('metamon');
    expect(tourney2Json.standings[0].sonnebornBerger).toBe(2150);
    expect((await h.getRaw('/tours/1.json')).status).toBe(404);
    expect((await h.getRaw('/arena/tournaments/1/rules.json')).status).toBe(404);
  });

  test('renders Matches headers, series scores, or 3-card details on Best-of-3 tournaments',
    async () => {
      db.upsertTournament({
        id: '4',
        name: 'Winter ’26 — VGC 2026 Reg M-C OTS BO3',
        format: 'gen9championsvgc2026regmc',
        version: '0.11.0',
        rulesJson: JSON.stringify(['Open Team Sheets', 'Best of = 3']),
        gamesPerMatchup: 8,
        parallelTables: 2,
        hardware: 'GCP L4 Spot',
        status: 'running',
        startsAt: DAY_2,
      });
      const ent2 = db.getTournamentEntrants('2');
      for (const e of ent2) {
        db.upsertTournamentEntrant({
          tournamentId: '4',
          agentId: e.agentId,
          versionId: e.versionId,
          seed: e.seed,
          points: e.points,
          sonnebornBerger: e.sonnebornBerger,
          gameWins: e.gameWins,
          gameLosses: e.gameLosses,
          gameTies: e.gameTies,
          elo: e.elo,
          se: e.se,
          finalRank: e.finalRank,
        });
      }
      db.upsertTournamentGame({
        id: 'vgc-bo3-0001',
        tournamentId: '4',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: 1,
        status: 'completed',
        outcome: 'W',
        p1: {
          versionId: ent2[0].versionId,
          team: '|Incineroar|Sitrus Berry]Rillaboom|Assault Vest',
        },
        p2: {
          versionId: ent2[1].versionId,
          team: '|Flutter Mane|Booster Energy]Urshifu-Rapid-Strike|Focus Sash',
        },
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome: 'W',
            turns: 8,
            endReason: 'normal',
            p1: {bankSeconds: 140},
            p2: {bankSeconds: 130},
          },
          {
            gameNumber: 2,
            seed: '5,6,7,8',
            outcome: 'L',
            turns: 10,
            endReason: 'normal',
            p1: {bankSeconds: 125},
            p2: {bankSeconds: 135},
          },
          {
            gameNumber: 3,
            seed: '9,10,11,12',
            outcome: 'W',
            turns: 8,
            endReason: 'timeout',
            p1: {bankSeconds: 120},
            p2: {bankSeconds: 0},
          },
        ],
        completedAt: DAY_3,
      });
      const t4Dir = path.join(tmpPublic, 'arena', 'tournaments', '4');
      fs.mkdirSync(t4Dir, {recursive: true});
      fs.writeFileSync(
        path.join(t4Dir, 'vgc-bo3-0001-g1.log.json'),
        '{"log":["|win|Metamon"]}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(t4Dir, 'vgc-bo3-0001-g2.log.json'),
        '{"log":["|win|Foul Play"]}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(t4Dir, 'vgc-bo3-0001-g3.log.json'),
        '{"log":["|win|Metamon"]}\n',
        'utf8'
      );

      const tourney4Html = await h.getText('/arena/tournaments/4/');
      expect(tourney4Html).toContain('<h2><a href="#games" class="subtle">Matches</a></h2>');
      expect(tourney4Html).toContain('<th>Match</th>');
      expect(tourney4Html).toContain('<strong>2</strong>–1');
      expect(tourney4Html).toContain('class="battle-detail-grid bo3-grid"');
      expect(tourney4Html).toContain('<span>Game 3</span>');
      expect(tourney4Html).not.toContain('Seeds:');
      expect(tourney4Html).not.toContain('Seed:');
      expect(tourney4Html).not.toContain('1,2,3,4');
      expect(tourney4Html).toContain('/arena/tournaments/4/vgc-bo3-0001-g1.log.json');
      expect(tourney4Html).toContain('/arena/tournaments/4/vgc-bo3-0001-g2.log.json');
      expect(tourney4Html).toContain('/arena/tournaments/4/vgc-bo3-0001-g3.log.json');
      expect(tourney4Html).toContain('data-total-games="3"');
      expect(tourney4Html).toContain('data-same-seats="1"');
    });

  test('emits status-aware tournament meta descriptions', async () => {
    const extractDesc = (html: string) =>
      /<meta name="description" content="([^"]+)">/.exec(html)?.[1];
    const completedDesc = extractDesc(await h.getText('/arena/tournaments/1/'));
    expect(completedDesc).toContain(
      'completed competitive Pokémon AI tournament for Pokémon Showdown bots'
    );
    expect(completedDesc).toContain('[Gen 1] OU');
    expect(completedDesc).toContain('won by Jaxcalibur');

    const runningDesc = extractDesc(await h.getText('/arena/tournaments/2/'));
    expect(runningDesc).toContain(
      'live competitive Pokémon AI tournament for Pokémon Showdown bots'
    );

    const scheduledDesc = extractDesc(await h.getText('/arena/tournaments/3/'));
    expect(scheduledDesc).toContain(
      'upcoming competitive Pokémon AI tournament for Pokémon Showdown bots'
    );
    expect(scheduledDesc).toContain('[Gen 9 Champions] VGC 2026 Reg M-C');
  });
});

describe('ladder match Elo deltas and stats routes', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;
  let h: RenderHarness;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-stats-'));
    tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    forceLadderActive(db, 'gen1ou20261109');
    const vFoul = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
    const vMeta = createVersionAndPassSmoke(db, 'metamon', '1.3.0', ['gen1ou20261109'], DAY_1);
    playMatch(db, 'gen1ou20261109', vFoul, vMeta, 'W', 'T', DAY_3 + 100);
    playMatch(db, 'gen1ou20261109', vFoul, vMeta, 'L', 'T', DAY_3 + 105);
    h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('renders match Elo deltas on /arena/battles/', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain('<strong>1.5</strong>–0.5');
    expect(battlesHtml).toContain('0.5–<strong>1.5</strong>');
    expect(battlesHtml).toMatch(/<span class="elo-delta yes" title="\d+ → \d+">\+\d+<\/span>/);
    expect(battlesHtml).toMatch(/<span class="elo-delta no" title="\d+ → \d+">-\d+<\/span>/);
    expect(battlesHtml).toContain('elo-delta');
  });

  test('renders match Elo deltas on /projects/<slug>', async () => {
    const profileHtml = await h.getText('/projects/foul-play/');
    expect(profileHtml).toMatch(
      /<span class="elo-delta (yes|no)" title="\d+ → \d+">[+-]\d+<\/span>/
    );
    expect(profileHtml).toContain('elo-delta');
  });

  test('serves /arena/stats/ HTML with KPI overview', async () => {
    const html = await h.getText('/arena/stats/');
    expect(html).toContain('id="throughput-svg"');
    expect(html).toContain('id="scatter-svg"');
    expect(html).toContain('id="stats-ladders-table"');
    expect(html).toContain('id="records"');
    expect(html).toContain('id="av-records"');
  });

  test('formats unbeaten (U) compact streaks with tooltips', () => {
    const u = render.computeStreakDisplay({
      matches: 15,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 6,
      maxLossStreak: 2,
      currentUnbeatenStreak: 14,
      currentWinlessStreak: 1,
      maxUnbeatenStreak: 21,
      maxWinlessStreak: 3,
    });
    expect(u.text).toBe('U14');
    expect(String(u.node)).toContain('class="yes"');
    expect(u.title).toContain('14 unbeaten');
    expect(u.title).toContain('21 unbeaten / 3 winless');
  });

  test('formats slump (S) compact streaks with tooltips', () => {
    const s = render.computeStreakDisplay({
      matches: 10,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 2,
      maxLossStreak: 3,
      currentUnbeatenStreak: 1,
      currentWinlessStreak: 6,
      maxUnbeatenStreak: 4,
      maxWinlessStreak: 6,
    });
    expect(s.text).toBe('S6');
    expect(String(s.node)).toContain('class="no"');
    expect(s.title).toContain('6 winless');
  });

  test('formats pure-tie (T) compact streaks with tooltips', () => {
    const t = render.computeStreakDisplay({
      matches: 2,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 0,
      maxLossStreak: 0,
      currentUnbeatenStreak: 2,
      currentWinlessStreak: 2,
      maxUnbeatenStreak: 2,
      maxWinlessStreak: 2,
    });
    expect(t.text).toBe('T2');
    expect(t.title).toContain('2 consecutive ties');
  });

  test('orders U/S streak sort values monotonically by displayed streak length', () => {
    const u4 = render.computeStreakDisplay({
      matches: 4,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 1,
      maxLossStreak: 0,
      currentUnbeatenStreak: 4,
      currentWinlessStreak: 3,
      maxUnbeatenStreak: 4,
      maxWinlessStreak: 3,
    });
    const u3 = render.computeStreakDisplay({
      matches: 3,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 2,
      maxLossStreak: 0,
      currentUnbeatenStreak: 3,
      currentWinlessStreak: 1,
      maxUnbeatenStreak: 3,
      maxWinlessStreak: 1,
    });
    const n3 = render.computeStreakDisplay({
      matches: 3,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 0,
      maxLossStreak: 2,
      currentUnbeatenStreak: 1,
      currentWinlessStreak: 3,
      maxUnbeatenStreak: 1,
      maxWinlessStreak: 3,
    });
    const n4 = render.computeStreakDisplay({
      matches: 4,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 0,
      maxLossStreak: 1,
      currentUnbeatenStreak: 3,
      currentWinlessStreak: 4,
      maxUnbeatenStreak: 3,
      maxWinlessStreak: 4,
    });
    expect(u4.sortVal).toBeGreaterThan(u3.sortVal);
    expect(u3.sortVal).toBeGreaterThan(0);
    expect(n3.sortVal).toBeLessThan(0);
    expect(n4.sortVal).toBeLessThan(n3.sortVal);
  });

  const mkStreak = (
    w: number,
    l: number,
    u: number,
    n: number
  ) => render.computeStreakDisplay({
    matches: Math.max(w, l, u, n, 1),
    currentWinStreak: w,
    currentLossStreak: l,
    maxWinStreak: w,
    maxLossStreak: l,
    currentUnbeatenStreak: u,
    currentWinlessStreak: n,
    maxUnbeatenStreak: u,
    maxWinlessStreak: n,
  });

  test('elevates unbeaten streak over win streak at 4x threshold', () => {
    const w1u3 = mkStreak(1, 0, 3, 0);
    expect(w1u3.text).toBe('W1');
    expect(String(w1u3.node)).not.toContain('class="yes"');

    const w1u4 = mkStreak(1, 0, 4, 0);
    expect(w1u4.text).toBe('U4');
    expect(String(w1u4.node)).toContain('class="yes"');

    const w5u19 = mkStreak(5, 0, 19, 0);
    expect(w5u19.text).toBe('W5');
    expect(String(w5u19.node)).toContain('class="yes"');

    const w5u20 = mkStreak(5, 0, 20, 0);
    expect(w5u20.text).toBe('U20');
    expect(String(w5u20.node)).toContain('class="yes"');

    const w5u47 = mkStreak(5, 0, 47, 0);
    expect(w5u47.text).toBe('U47');
    expect(String(w5u47.node)).toContain('class="yes"');
    expect(w5u47.title).toContain('Current: 5 consecutive wins (47 unbeaten)');
  });

  test('elevates winless streak over loss streak at 4x threshold', () => {
    const l1n3 = mkStreak(0, 1, 0, 3);
    expect(l1n3.text).toBe('L1');
    expect(String(l1n3.node)).not.toContain('class="no"');

    const l1n4 = mkStreak(0, 1, 0, 4);
    expect(l1n4.text).toBe('S4');
    expect(String(l1n4.node)).toContain('class="no"');

    const l5n19 = mkStreak(0, 5, 0, 19);
    expect(l5n19.text).toBe('L5');
    expect(String(l5n19.node)).toContain('class="no"');

    const l5n20 = mkStreak(0, 5, 0, 20);
    expect(l5n20.text).toBe('S20');
    expect(String(l5n20.node)).toContain('class="no"');
  });

  test('orders streak sortVal monotonically across win, unbeaten, loss, or winless tiers', () => {
    const ordered = [
      mkStreak(0, 5, 0, 20),
      mkStreak(0, 5, 0, 19),
      mkStreak(0, 0, 1, 19),
      mkStreak(0, 1, 0, 4),
      mkStreak(0, 1, 0, 3),
      mkStreak(0, 0, 1, 3),
      mkStreak(0, 0, 1, 1),
      mkStreak(0, 0, 3, 1),
      mkStreak(1, 0, 3, 0),
      mkStreak(1, 0, 4, 0),
      mkStreak(0, 0, 19, 1),
      mkStreak(5, 0, 19, 0),
      mkStreak(5, 0, 20, 0),
      mkStreak(5, 0, 47, 0),
      mkStreak(0, 0, 48, 1),
    ];
    for (let i = 1; i < ordered.length; i++) {
      expect(ordered[i].sortVal).toBeGreaterThan(ordered[i - 1].sortVal);
    }
  });

  test('omits redundant unbeaten/winless suffix on pure win or loss tooltips', () => {
    const pureWin = render.formatStreakTooltip({
      matches: 5,
      currentWinStreak: 5,
      currentLossStreak: 0,
      maxWinStreak: 5,
      maxLossStreak: 0,
      currentUnbeatenStreak: 5,
      currentWinlessStreak: 0,
      maxUnbeatenStreak: 5,
      maxWinlessStreak: 0,
    });
    expect(pureWin).toContain('Current: 5 consecutive wins\n');
    expect(pureWin).not.toContain('(5 unbeaten)');

    const extendedWin = render.formatStreakTooltip({
      matches: 5,
      currentWinStreak: 2,
      currentLossStreak: 0,
      maxWinStreak: 2,
      maxLossStreak: 0,
      currentUnbeatenStreak: 4,
      currentWinlessStreak: 0,
      maxUnbeatenStreak: 4,
      maxWinlessStreak: 1,
    });
    expect(extendedWin).toContain('Current: 2 consecutive wins (4 unbeaten)\n');

    const pureLoss = render.formatStreakTooltip({
      matches: 3,
      currentWinStreak: 0,
      currentLossStreak: 3,
      maxWinStreak: 0,
      maxLossStreak: 3,
      currentUnbeatenStreak: 0,
      currentWinlessStreak: 3,
      maxUnbeatenStreak: 0,
      maxWinlessStreak: 3,
    });
    expect(pureLoss).toContain('Current: 3 consecutive losses\n');
    expect(pureLoss).not.toContain('(3 winless)');
  });

  test('formatStreakTooltip omits Current line when all current streaks are zero', () => {
    const tip = render.formatStreakTooltip({
      matches: 10,
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 4,
      maxLossStreak: 2,
      currentUnbeatenStreak: 0,
      currentWinlessStreak: 0,
      maxUnbeatenStreak: 6,
      maxWinlessStreak: 3,
    });
    expect(tip).toBe('Longest: 6 unbeaten / 3 winless · 4W / 2L');
  });

  test('renders balanced profile overview with Peak or Streaks tables', async () => {
    const html = await h.getText('/projects/foul-play/');
    expect(html).toContain('id="profile-peak"');
    expect(html).toContain('id="profile-streaks"');
    expect(html).toContain('id="streaks-tbody"');
    expect(html).not.toContain('id="stat-peak"');
    expect(html).not.toContain('id="stat-streak"');
  });

  test('exposes unbeaten/winless streak fields in /projects/:slug.json', async () => {
    const doc = await h.getJson<{
      ladders: Array<{
        slot: string;
        stats?: {
          currentUnbeatenStreak: number;
          currentWinlessStreak: number;
          maxUnbeatenStreak: number;
          maxWinlessStreak: number;
        };
        versions: Array<{
          currentUnbeatenStreak: number;
          maxUnbeatenStreak: number;
        }>;
      }>;
    }>('/projects/foul-play.json');
    const rby = doc.ladders.find(l => l.slot === 'rby')!;
    expect(typeof rby.stats?.maxUnbeatenStreak).toBe('number');
    expect(typeof rby.stats?.maxWinlessStreak).toBe('number');
    expect(typeof rby.versions[0]?.maxUnbeatenStreak).toBe('number');
  });

  test('serves matching /arena/stats.json mirror at /arena/stats/index.json', async () => {
    const dot = await h.getJson('/arena/stats.json');
    const idx = await h.getJson('/arena/stats/index.json');
    expect(dot).toEqual(idx);
    expect((dot as {totalMatches: number}).totalMatches).toBeGreaterThanOrEqual(2);
  });

  test('includes ladder stats in /arena/ladders/rby.json', async () => {
    const doc = await h.getJson<{stats?: {summary: {matches: number}}}>('/arena/ladders/rby.json');
    expect(doc.stats?.summary.matches).toBeGreaterThanOrEqual(2);
  });

  test('includes per-ladder metrics in /projects/foul-play.json', async () => {
    const doc = await h.getJson<{
      ladders: Array<{slot: string; metrics?: {matches: number}}>;
    }>('/projects/foul-play.json');
    const rby = doc.ladders.find(l => l.slot === 'rby');
    expect(rby?.metrics?.matches).toBeGreaterThanOrEqual(2);
  });

  test('scopes ladder standings rows strictly to #standings in client script', async () => {
    const html = await h.getText('/arena/ladders/rby/');
    expect(html).toMatch(/<script defer src="\/assets\/client-ladder\.[0-9a-f]{8}\.js"><\/script>/);
    const js = bundleClient('client-ladder');
    expect(js).toContain('#standings .standings-table tbody tr');
    expect(js).toContain('table.stats-table tbody');
  });

  test('persists ladder version filter selection in localStorage', async () => {
    const html = await h.getText('/arena/ladders/rby/');
    expect(html).toMatch(/<script defer src="\/assets\/client-ladder\.[0-9a-f]{8}\.js"><\/script>/);
    const js = bundleClient('client-ladder');
    expect(js).toContain('pkmn-ladder-versions');
    expect(js).toContain('localStorage.setItem');
    expect(js).toContain('localStorage.getItem');
  });
});

describe('SSR cache invalidation', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-inv-'));
    tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('invalidates /arena/battles/ ETag immediately on POST /api/arena/match-complete',
    async () => {
      forceLadderActive(db, 'gen1ou20261109');
      const v1 = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
      const v2 = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});

      try {
        const initialRes = await h.getRaw('/arena/battles/');
        const initialEtag = initialRes.headers.get('etag')!;
        expect(
          (await h.getRaw('/arena/battles/', {headers: {'If-None-Match': initialEtag}})).status
        ).toBe(304);

        const res = await fetch(`${h.baseUrl}/api/arena/match-complete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ARENA_SECRET}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            match: {
              id: 'gen1ou-0000000abc',
              ladderId: 'gen1ou20261109',
              p1VersionId: v1,
              p2VersionId: v2,
              seed: '1,2,3,4',
              category: 'WW',
              games: [
                {
                  outcome: 'W',
                  turns: 25,
                  endReason: 'normal',
                  p1: {peakRam: 900, bankSeconds: 150, meanTurnMillis: 300},
                  p2: {peakRam: 1100, bankSeconds: 140, meanTurnMillis: 420},
                },
                {
                  outcome: 'W',
                  turns: 30,
                  endReason: 'normal',
                  p1: {peakRam: 900, bankSeconds: 150, meanTurnMillis: 300},
                  p2: {peakRam: 1100, bankSeconds: 135, meanTurnMillis: 420},
                },
              ],
              completedAt: NOW,
            },
          }),
        });
        expect(res.status).toBe(200);

        const afterRes = await h.getRaw('/arena/battles/', {
          headers: {'If-None-Match': initialEtag},
        });
        expect(afterRes.status).toBe(200);
        expect(afterRes.headers.get('etag')).not.toBe(initialEtag);
        expect(await afterRes.text()).toContain('gen1ou-0000000abc');
      } finally {
        await h.close();
      }
    });

  test('updates /arena/index.json anchor rating immediately after pkmn set-anchor', async () => {
    forceLadderActive(db, 'gen1ou20261109');
    const v1 = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    const v2 = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
    playMatch(db, 'gen1ou20261109', v1, v2, 'W', 'W', NOW);

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      await h.getJson<render.StandingsDocument>('/arena/index.json');
      await runPkmnCli(['set-anchor', 'gen1ou20261109', 'foul-play', '1.4.0'], {
        db,
        publicDir: tmpPublic,
        now: NOW + 10,
        log: () => undefined,
      });
      const updated = await h.getJson<render.StandingsDocument>('/arena/index.json');
      const foulAnchor = updated.ladders.rby.standings.find(s => s.slug === 'foul-play');
      expect(foulAnchor?.isAnchor).toBe(true);
      expect(foulAnchor?.elo).toBe(1500);
      expect(foulAnchor?.ci95).toBeGreaterThan(0);
    } finally {
      await h.close();
    }
  });

  const setupAnchorBase = () => {
    forceLadderActive(db, 'gen1ou20261109');
    const vFoul = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
    const vAnchor = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    db.setLadderAnchor('gen1ou20261109', 'metamon', '1.0.0', DAY_1 + 10);

    for (let i = 0; i < 110; i++) {
      const g2: ratings.GameOutcome = i % 3 === 0 ? 'L' : 'W';
      playMatch(db, 'gen1ou20261109', vAnchor, vFoul, 'W', g2, DAY_1 + 50 + i);
    }
    return {vFoul, vAnchor};
  };

  const addTwoStrongerVersions = (vFoul: number, vAnchor: number) => {
    db.refundCooldown('metamon', DAY_2);
    const v15 = createVersionAndPassSmoke(db, 'metamon', '1.5.0', ['gen1ou20261109'], DAY_2);
    for (let i = 0; i < 65; i++) {
      const g2: ratings.GameOutcome = i % 4 === 0 ? 'L' : 'W';
      playMatch(db, 'gen1ou20261109', v15, vAnchor, 'W', g2, DAY_2 + 50 + i);
      playMatch(db, 'gen1ou20261109', v15, vFoul, 'W', g2, DAY_2 + 200 + i);
    }

    db.refundCooldown('metamon', DAY_3);
    const metaAgent = db.getAgentBySlug('metamon')!;
    const v20Sub = db.createSubmission({
      agentId: metaAgent.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://example.com/metamon-2.0.0.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: DAY_3,
    });
    const v20Res = db.applySubmissionStatus({
      versionId: v20Sub.id,
      smokeStatus: 'passed',
      now: DAY_3 + 5,
    });

    for (let i = 0; i < 80; i++) {
      const g2: ratings.GameOutcome = i % 4 === 0 ? 'L' : 'W';
      playMatch(db, 'gen1ou20261109', v20Sub.id, v15, 'W', g2, DAY_3 + 50 + i);
      playMatch(db, 'gen1ou20261109', v20Sub.id, vAnchor, 'W', g2, DAY_3 + 200 + i);
    }
    return {metaAgent, v15, v20Res};
  };

  test('renders solo anchor version as bold primary with real CI', async () => {
    setupAnchorBase();
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const initialHtml = await h.getText('/arena/ladders/rby/');
      expect(initialHtml).toMatch(
        new RegExp(
          '<td class="num"><input id="anchor-elo" class="anchor-elo-input anchor-ranked"' +
          '[^>]*value="1500"[^>]*> <span class="muted">±[1-9]\\d*</span></td>'
        )
      );
    } finally {
      await h.close();
    }
  });

  test('dims anchor outside Best filter alongside two stronger active versions', async () => {
    const {vFoul, vAnchor} = setupAnchorBase();
    const {v20Res} = addTwoStrongerVersions(vFoul, vAnchor);
    expect(v20Res.retiredByLadder).toEqual({});

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const lbHtml = await h.getText('/arena/ladders/rby/');
      const doc = await h.getJson<render.StandingsDocument>('/arena/index.json');
      const metaRows = doc.ladders.rby.standings.filter(r => r.slug === 'metamon');
      expect(metaRows.map(r => `${r.version}:${r.role}:${r.rank ?? 'unranked'}`)).toEqual([
        '2.0.0:champion:1',
        '1.5.0:challenger:unranked',
        '1.0.0:challenger:unranked',
      ]);

      const tbodyRe = /<table class="standings-table">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/;
      const tbodyMatch = tbodyRe.exec(lbHtml);
      expect(tbodyMatch).not.toBeNull();
      const trs = Array.from(tbodyMatch![1].matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g), m => m[0]);
      const tr20 = trs.find(r => r.includes('<code class="muted">2.0.0</code>'))!;
      const tr15 = trs.find(r => r.includes('<code class="muted">1.5.0</code>'))!;
      const tr10 = trs.find(r => r.includes('<code class="muted">1.0.0</code>'))!;

      expect(tr20).not.toContain('class="secondary"');
      expect(tr20).toContain('data-active="true"');
      expect(tr20).toContain('data-best="true"');

      expect(tr15).toContain('class="secondary"');
      expect(tr15).toContain('data-active="true"');
      expect(tr15).not.toContain('data-best="true"');

      expect(tr10).toContain('class="secondary"');
      expect(tr10).toContain('data-active="true"');
      expect(tr10).not.toContain('data-best="true"');
      expect(tr10).not.toContain('data-retired="true"');
      expect(tr10).toMatch(
        new RegExp(
          '<td class="num"><input id="anchor-elo" class="anchor-elo-input"' +
          '[^>]*value="1500"[^>]*> <span class="muted">±[1-9]\\d*</span></td>'
        )
      );
    } finally {
      await h.close();
    }
  });

  test('retires weakest non-anchor version when submitting a fourth version', () => {
    const {vFoul, vAnchor} = setupAnchorBase();
    const {metaAgent, v15} = addTwoStrongerVersions(vFoul, vAnchor);

    db.refundCooldown('metamon', DAY_3 + 500);
    const v25Sub = db.createSubmission({
      agentId: metaAgent.id,
      version: '2.5.0',
      package: 'bundle',
      url: 'https://example.com/metamon-2.5.0.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: DAY_3 + 510,
    });
    const v25Res = db.applySubmissionStatus({
      versionId: v25Sub.id,
      smokeStatus: 'passed',
      now: DAY_3 + 520,
    });
    expect(v25Res.retiredByLadder).toEqual({gen1ou20261109: v15});

    const after4th = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'metamon');
    const byVer = new Map(after4th.map(e => [e.version, e.role]));
    expect(byVer.get('2.0.0')).toBe('champion');
    expect(byVer.get('2.5.0')).toBe('challenger');
    expect(byVer.get('1.0.0')).toBe('challenger');
    expect(byVer.get('1.5.0')).toBe('retired');
  });

  test('refreshes /arena/ relative timestamps across 15-second idle buckets', async () => {
    forceLadderActive(db, 'gen1ou20261109');
    const v1 = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    const v2 = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
    playMatch(db, 'gen1ou20261109', v1, v2, 'W', 'W', NOW - 10);

    let currentNow = NOW;
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: () => currentNow});
    try {
      const initialHtml = await h.getText('/arena/');
      expect(initialHtml).toContain('>10s ago<');

      currentNow = NOW + 120;
      const refreshedHtml = await h.getText('/arena/');
      expect(refreshedHtml).toContain('>2m ago<');
    } finally {
      await h.close();
    }
  });

  test('refreshes /arena/tournaments/:id/ relative timestamps across 15-second idle buckets',
    async () => {
      const vMeta = createVersionAndPassSmoke(db, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
      const vFoul = createVersionAndPassSmoke(db, 'foul-play', '1.4.0', ['gen1ou20261109'], DAY_1);
      const agentMeta = db.getAgentBySlug('metamon')!;
      const agentFoul = db.getAgentBySlug('foul-play')!;

      db.upsertTournament({
        id: '1',
        name: 'Spring ’26 — [Gen 1] OU',
        format: 'gen1ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'Isolated GCP c3-standard-22 VMs',
        status: 'completed',
        startsAt: DAY_1,
        completedAt: NOW - 10,
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: agentMeta.id,
        versionId: vMeta,
        seed: 1,
        points: 1,
        sonnebornBerger: 0,
        gameWins: 1,
        gameLosses: 0,
        gameTies: 0,
        elo: 1520,
        se: 30,
        finalRank: 1,
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: agentFoul.id,
        versionId: vFoul,
        seed: 2,
        points: 0,
        sonnebornBerger: 0,
        gameWins: 0,
        gameLosses: 1,
        gameTies: 0,
        elo: 1480,
        se: 30,
        finalRank: 2,
      });
      db.upsertTournamentGame({
        id: 'gen1ou-0000000001',
        tournamentId: '1',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: 1,
        status: 'completed',
        outcome: 'W',
        p1: {versionId: vMeta, team: '|Tauros|'},
        p2: {versionId: vFoul, team: '|Snorlax|'},
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome: 'W',
            turns: 20,
            endReason: 'normal',
            p1: {bankSeconds: 140},
            p2: {bankSeconds: 130},
          },
        ],
        completedAt: NOW - 10,
      });

      let currentNow = NOW;
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: () => currentNow});
      try {
        const initialHtml = await h.getText('/arena/tournaments/1/');
        expect(initialHtml).toContain('>10s ago<');

        currentNow = NOW + 120;
        const refreshedHtml = await h.getText('/arena/tournaments/1/');
        expect(refreshedHtml).toContain('>2m ago<');
      } finally {
        await h.close();
      }
    });

  test('invalidates /projects/ ETag when projects.dj changes on disk', async () => {
    const tmpStatic = path.join(tmpDir, 'static');
    fs.mkdirSync(tmpStatic, {recursive: true});
    for (const file of ['projects.dj', 'projects.yml', 'projects.bib']) {
      fs.copyFileSync(root('static', file), path.join(tmpStatic, file));
    }
    fs.symlinkSync(root('static', 'style'), path.join(tmpStatic, 'style'));

    const h = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      staticDir: tmpStatic,
      now: NOW,
    });
    try {
      const initialRes = await h.getRaw('/projects/');
      const initialEtag = initialRes.headers.get('etag')!;
      expect(
        (await h.getRaw('/projects/', {headers: {'If-None-Match': initialEtag}})).status
      ).toBe(304);

      const djPath = path.join(tmpStatic, 'projects.dj');
      fs.appendFileSync(djPath, '\nUpdated catalog intro blurb.\n');
      const bumpedTime = new Date(Date.now() + 5000);
      fs.utimesSync(djPath, bumpedTime, bumpedTime);

      const updatedRes = await h.getRaw('/projects/', {
        headers: {'If-None-Match': initialEtag},
      });
      expect(updatedRes.status).toBe(200);
      expect(updatedRes.headers.get('etag')).not.toBe(initialEtag);
      expect(await updatedRes.text()).toContain('Updated catalog intro blurb.');
    } finally {
      await h.close();
    }
  });

  async function withCompanyProjectsHarness<T>(
    projectsYaml: string,
    fn: (h: Awaited<ReturnType<typeof startRenderHarness>>) => Promise<T>
  ): Promise<T> {
    const tmpStatic = path.join(tmpDir, 'company-static');
    fs.mkdirSync(tmpStatic, {recursive: true});
    for (const file of ['projects.dj', 'projects.bib']) {
      fs.copyFileSync(root('static', file), path.join(tmpStatic, file));
    }
    fs.writeFileSync(path.join(tmpStatic, 'projects.yml'), projectsYaml, 'utf8');
    fs.symlinkSync(root('static', 'style'), path.join(tmpStatic, 'style'));

    db.syncProjectsFromYaml(projectsYaml, undefined, NOW);
    const h = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      staticDir: tmpStatic,
      now: NOW,
    });
    try {
      return await fn(h);
    } finally {
      await h.close();
    }
  }

  const COMPANY_PROJECTS_YAML = [
    '- name: Foul Play',
    '  company:',
    '    name: Silph Co.',
    '    url: https://silph.example',
    '  active: 2019',
    '  license: GPL-3.0',
    '  source: https://github.com/pmariglia/showdown',
    '  arena:',
    '    owners:',
    '      pmariglia: pmariglia.535629',
    '- name: Technical Machine',
    '  company:',
    '    name: Devon Corp',
    '    url: https://devon.example',
    '  active: 2010',
    '  arena:',
    '    owners:',
    '      davidstone: davidstone.50001',
    '- name: Plain Org Agent',
    '  company: Macro Cosmos',
    '  active: 2026',
    '- name: Indie Agent',
    '  active: 2026',
    '',
  ].join('\n');

  test('renders linked company row on /projects/', async () => {
    await withCompanyProjectsHarness(COMPANY_PROJECTS_YAML, async h => {
      const html = await h.getText('/projects/');
      expect(html).toContain(
        '<tr><td><strong>Company</strong></td>' +
        '<td><a href="https://silph.example" class="subtle">Silph Co.</a></td></tr>'
      );
      expect(html).not.toMatch(/id="IndieAgent"[\s\S]*?<strong>Company<\/strong>/);
    });
  });

  test('renders plain company name without URL on /projects/', async () => {
    await withCompanyProjectsHarness(COMPANY_PROJECTS_YAML, async h => {
      const html = await h.getText('/projects/');
      expect(html).toContain(
        '<tr><td><strong>Company</strong></td><td>Macro Cosmos</td></tr>'
      );
    });
  });

  test('renders linked company row on active /projects/:slug/ profile', async () => {
    await withCompanyProjectsHarness(COMPANY_PROJECTS_YAML, async h => {
      db.setAgentLadders('foul-play', ALL_SLOTS, NOW);
      const ladder = db.getLadders().find(l => l.slot === 'rby')!;
      forceLadderActive(db, ladder.id);
      createVersionAndPassSmoke(db, 'foul-play', '1.0.0', [ladder.id], DAY_1);

      const html = await h.getText('/projects/foul-play/');
      expect(html).toContain(
        '<tr><td><strong>Company</strong></td>' +
        '<td><a href="https://silph.example" class="subtle">Silph Co.</a></td></tr>'
      );
      expect(html.indexOf('<strong>Author</strong>')).toBeLessThan(
        html.indexOf('<strong>Company</strong>')
      );
      expect(html.indexOf('<strong>Company</strong>')).toBeLessThan(
        html.indexOf('<strong>Active</strong>')
      );
    });
  });

  test('renders linked company row on zero-entry /projects/:slug/ profile', async () => {
    await withCompanyProjectsHarness(COMPANY_PROJECTS_YAML, async h => {
      const html = await h.getText('/projects/technical-machine/');
      expect(html).toContain(
        '<tr><td><strong>Company</strong></td>' +
        '<td><a href="https://devon.example" class="subtle">Devon Corp</a></td></tr>'
      );
    });
  });

  test('exposes company metadata in /projects/:slug.json', async () => {
    await withCompanyProjectsHarness(COMPANY_PROJECTS_YAML, async h => {
      const doc = await h.getJson<{
        metadata?: {company?: {name: string; url: string}};
      }>('/projects/foul-play.json');
      expect(doc.metadata?.company).toEqual({
        name: 'Silph Co.',
        url: 'https://silph.example',
      });
    });
  });

  const SMOGON_AUTHOR_PROJECTS_YAML = [
    '- name: Smogon Linked',
    '  active: 2026',
    '  arena:',
    '    owners:',
    '      gh-alice: AliceSmogon.12345',
    '- name: Coauthored Agent',
    '  active: 2026',
    '  arena:',
    '    owners:',
    '      gh-bob: BobSmogon.23456',
    '      gh-carol: carol.ai.34567',
    '',
  ].join('\n');

  test('links active /projects/:slug/ author to Smogon profile', async () => {
    await withCompanyProjectsHarness(SMOGON_AUTHOR_PROJECTS_YAML, async h => {
      db.setAgentLadders('smogon-linked', ALL_SLOTS, NOW);
      const ladder = db.getLadders().find(l => l.slot === 'rby')!;
      forceLadderActive(db, ladder.id);
      createVersionAndPassSmoke(db, 'smogon-linked', '1.0.0', [ladder.id], DAY_1);

      const html = await h.getText('/projects/smogon-linked/');
      expect(html).toContain(
        '<tr><td><strong>Author</strong></td>' +
        '<td><a href="https://www.smogon.com/forums/members/12345/" class="subtle">' +
        'AliceSmogon</a></td></tr>'
      );
      expect(html).not.toContain('https://github.com/gh-alice');
    });
  });

  test('links zero-entry /projects/:slug/ co-authors to Smogon profiles', async () => {
    await withCompanyProjectsHarness(SMOGON_AUTHOR_PROJECTS_YAML, async h => {
      const html = await h.getText('/projects/coauthored-agent/');
      expect(html).toContain(
        '<tr><td><strong>Author</strong></td>' +
        '<td><a href="https://www.smogon.com/forums/members/23456/" class="subtle">' +
        'BobSmogon</a>, ' +
        '<a href="https://www.smogon.com/forums/members/34567/" class="subtle">' +
        'carol.ai</a></td></tr>'
      );
      expect(html).not.toContain('https://github.com/gh-bob');
      expect(html).not.toContain('https://github.com/gh-carol');
    });
  });

  function seedInlineVgcBattleFixture() {
    forceLadderActive(db, 'gen9championsvgc2026regmc');
    const vFoul = createVersionAndPassSmoke(
      db, 'foul-play', '1.4.0', ['gen9championsvgc2026regmc'], DAY_1
    );
    const vJax = createVersionAndPassSmoke(
      db, 'jaxcalibur', '1.1.0', ['gen9championsvgc2026regmc'], DAY_1
    );

    const unknownHash = hashTeam('|Incineroar|Sitrus Berry]Rillaboom|Assault Vest');
    const p1OwnedHash = formatPoolTeamLabel('|Archaludon|Power Herb]Pelipper|Focus Sash', 'P1');

    db.recordCompletedMatch({
      match: {
        id: 'vgc-0000001',
        ladderId: 'gen9championsvgc2026regmc',
        p1VersionId: vFoul,
        p2VersionId: vJax,
        seed: '99,88,77,66',
        p1TeamLabel: unknownHash,
        p2TeamLabel: p1OwnedHash,
        category: 'WL',
        games: [
          {
            outcome: 'W',
            turns: 11,
            endReason: 'normal',
            p1: {peakRam: 1180, bankSeconds: 132, meanTurnMillis: 295},
            p2: {peakRam: 2050, bankSeconds: 104, meanTurnMillis: 590},
          },
          {
            outcome: 'L',
            turns: 14,
            endReason: 'timeout',
            p1: {peakRam: 1240, bankSeconds: 118, meanTurnMillis: 325},
            p2: {peakRam: 2150, bankSeconds: 0, meanTurnMillis: 690},
          },
        ],
        completedAt: NOW - 60,
      },
    });

    const liveDoc: arena.LiveDocument = {
      updatedAt: NOW,
      stale: false,
      live: {
        heartbeatSeq: 9,
        matchId: 'vgc-0000002',
        ladderId: 'gen9championsvgc2026regmc',
        slot: 'vgc',
        format: 'gen9championsvgc2026regmc',
        game: 1,
        turn: 4,
        activeSlot: 'p1',
        turnStartedAt: NOW - 2,
        turnBudgetSeconds: 148,
        incrementSeconds: 25,
        p1: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.4.0',
          bankSeconds: 148,
          lastTurnMillis: 290,
          meanTurnMillis: 300,
          ram: 1200,
          team: unknownHash,
        },
        p2: {
          slug: 'jaxcalibur',
          name: 'Jaxcalibur',
          version: '1.1.0',
          bankSeconds: 145,
          lastTurnMillis: 410,
          meanTurnMillis: 405,
          ram: 2100,
          team: p1OwnedHash,
        },
      },
      recentMatches: db.getRecentMatches(50).map(m => arena.enrichMatchView(tmpPublic, m)),
    };

    return {unknownHash, p1OwnedHash, liveDoc};
  }

  test('redacts active pool hashes to Team: P1/P2 Known on /arena/battles/', async () => {
    const {unknownHash, p1OwnedHash, liveDoc} = seedInlineVgcBattleFixture();
    const p1RawHash = p1OwnedHash.slice(3);
    const h = await startRenderHarness({db, publicDir: tmpPublic, liveDoc, now: NOW});
    try {
      const battlesIndex = await h.getText('/arena/battles/');
      expect(battlesIndex).toContain('Team: P1 Known</span>');
      expect(battlesIndex).toContain('Team: P2 Known</span>');
      expect(battlesIndex).not.toContain(unknownHash);
      expect(battlesIndex).not.toContain(p1RawHash);
      expect(battlesIndex).not.toContain(p1OwnedHash);
      expect(battlesIndex).toContain('data-detail-for="vgc-0000001"');
      expect(battlesIndex).toContain('<span>Game 1</span>');
      expect(battlesIndex).not.toContain('Client Telemetry');
      expect(battlesIndex).not.toContain('Outcome:</span>');
      expect(battlesIndex).not.toContain('Seed:');
      const detailStart = battlesIndex.indexOf('data-detail-for="vgc-0000001"');
      const detailEnd = battlesIndex.indexOf('</tr>', detailStart);
      expect(battlesIndex.slice(detailStart, detailEnd)).not.toContain('99,88,77,66');
      expect(battlesIndex).toContain('295 ms/turn');
      expect(battlesIndex).toContain('1,180 MiB');
      expect(battlesIndex).toContain('Timeout');
      expect(battlesIndex).toContain('id="battles-pager"');
    } finally {
      await h.close();
    }
  });

  test('swaps Game 2 Showdown seats with matching pool provenance on /arena/battles/', async () => {
    const {liveDoc} = seedInlineVgcBattleFixture();
    const h = await startRenderHarness({db, publicDir: tmpPublic, liveDoc, now: NOW});
    try {
      const battlesIndex = await h.getText('/arena/battles/');
      // Game 2 swaps Showdown seats: P1 = Match Player 2 (Jaxcalibur) with Team 1 (unknown,
      // redacted) & Match P2 telemetry; P2 = Match Player 1 (Foul Play) with Team 2 (known to
      // Foul Play, who is Game 2 Showdown P2 -> `Team: P2 Known`) & Match P1 telemetry.
      const g2Start = battlesIndex.indexOf('<span>Game 2</span>');
      const g2End = battlesIndex.indexOf('</div></div></div></td>', g2Start);
      const g2Html = battlesIndex.slice(g2Start, g2End);
      expect(g2Html).toMatch(
        new RegExp(
          '<span>P1 (?:<strong>)?Jaxcalibur(?:</strong>)?</span>' +
          '<span class="battle-detail-telemetry"><span class="telemetry-group">' +
          '<span><span class="battle-detail-metric">690 ms/turn</span>'
        )
      );
      expect(g2Html).toMatch(
        new RegExp(
          '<span>P2 (?:<strong>)?Foul Play(?:</strong>)? · ' +
          '<span class="battle-detail-metric" title="[^"]*Known to P2 \\(Foul Play\\)[^"]*">' +
          'Team: P2 Known</span>' +
          '</span><span class="battle-detail-telemetry"><span class="telemetry-group">' +
          '<span><span class="battle-detail-metric">325 ms/turn</span>'
        )
      );
    } finally {
      await h.close();
    }
  });

  test('redacts active pool hashes on project profile match cards', async () => {
    const {unknownHash, p1OwnedHash, liveDoc} = seedInlineVgcBattleFixture();
    const p1RawHash = p1OwnedHash.slice(3);
    const h = await startRenderHarness({db, publicDir: tmpPublic, liveDoc, now: NOW});
    try {
      const fpProfile = await h.getText('/projects/foul-play/');
      expect(fpProfile).toContain('<th>Version</th>');
      expect(fpProfile).not.toContain('<th>Ver.</th>');
      expect(fpProfile).toContain('data-detail-for="vgc-0000001"');
      expect(fpProfile).toContain('<span>Game 1</span>');
      expect(fpProfile).not.toContain('<tt>(P1)</tt>');
      expect(fpProfile).not.toContain('<tt>(P2)</tt>');
      expect(fpProfile).not.toContain('Client Telemetry');
      expect(fpProfile).not.toContain('Seed:');
      expect(fpProfile).not.toContain('99,88,77,66');
      expect(fpProfile).toContain('Team: P1 Known');
      expect(fpProfile).toContain('Team: P2 Known');
      expect(fpProfile).not.toContain(unknownHash);
      expect(fpProfile).not.toContain(p1RawHash);

      const jaxProfile = await h.getText('/projects/jaxcalibur/');
      expect(jaxProfile).not.toContain('<tt>(P1)</tt>');
      expect(jaxProfile).not.toContain('<tt>(P2)</tt>');
      expect(jaxProfile).not.toContain(unknownHash);
      expect(jaxProfile).not.toContain(p1RawHash);
    } finally {
      await h.close();
    }
  });

  test('returns 404 on per-battle subroutes while redirecting /battles', async () => {
    const {liveDoc} = seedInlineVgcBattleFixture();
    const h = await startRenderHarness({db, publicDir: tmpPublic, liveDoc, now: NOW});
    try {
      expect((await h.getRaw('/arena/battles/vgc-0000001')).status).toBe(404);
      expect((await h.getRaw('/arena/battles/vgc-0000001.json')).status).toBe(404);
      const aliasRedirect = await h.getRaw('/battles', {redirect: 'manual'});
      expect(aliasRedirect.status).toBe(301);
      expect(aliasRedirect.headers.get('location')).toBe('/arena/battles/');
    } finally {
      await h.close();
    }
  });

  test('syncs LIVE #topbar banner onto non-placeholder static pages until completed',
    async () => {
      seedStaticPublicAssets(tmpPublic);
      db.upsertTournament({
        id: '2',
        name: 'Tournament #2: VGC 2026 Reg M-C OTS BO3',
        format: 'gen9championsvgc2026regmc',
        version: '0.11.0',
        gamesPerMatchup: 8,
        parallelTables: 2,
        hardware: 'GCP L4 Spot',
        status: 'running',
        startsAt: NOW - 1800,
      });
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW, syncBanner: true});
      try {
        expect(fs.readFileSync(path.join(tmpPublic, 'index.html'), 'utf8'))
          .toContain('<span>\u25cf LIVE</span> Tournament #2: VGC 2026 Reg M-C OTS BO3');
        expect(fs.readFileSync(path.join(tmpPublic, 'arena', 'rules', 'index.html'), 'utf8'))
          .toContain('<span>\u25cf LIVE</span> Tournament #2: VGC 2026 Reg M-C OTS BO3');
        expect(fs.readFileSync(path.join(tmpPublic, 'background', 'index.html'), 'utf8'))
          .not.toContain('\u25cf LIVE');

        await runPkmnCli(
          ['set-tournament-status', '2', 'completed'],
          {db, publicDir: tmpPublic, now: NOW + 60, log: () => undefined}
        );
        expect(fs.readFileSync(path.join(tmpPublic, 'index.html'), 'utf8'))
          .not.toContain('\u25cf LIVE');
        expect(await h.getText('/arena/battles/')).not.toContain('\u25cf LIVE');
      } finally {
        await h.close();
      }
    });
});

const PACKED_VGC_FP = VGC_PASTES_FP.map(p => Teams.pack(Teams.import(p)));
const PACKED_VGC_JAX = VGC_PASTES_JAX.map(p => Teams.pack(Teams.import(p)));
const VGC_FP_LABEL = formatPoolTeamLabel(PACKED_VGC_FP[0], 'P1');
const VGC_JAX_LABEL = formatPoolTeamLabel(PACKED_VGC_JAX[0], undefined);

describe('JSON route parity & retired pool archives', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let db: db.Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-archive-'));
    tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    forceLadderActive(db, 'gen1ou20261109');
    forceLadderActive(db, 'gen9championsvgc2026regmc');

    const fpAgent = db.getAgentBySlug('foul-play')!;
    const jaxAgent = db.getAgentBySlug('jaxcalibur')!;
    const fpSub = db.createSubmission({
      agentId: fpAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: PACKED_VGC_FP},
      now: DAY_1,
    });
    const jaxSub = db.createSubmission({
      agentId: jaxAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/jax.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: PACKED_VGC_JAX},
      now: DAY_1,
    });
    db.applySubmissionStatus({versionId: fpSub.id, smokeStatus: 'passed', now: DAY_1 + 5});
    db.applySubmissionStatus({versionId: jaxSub.id, smokeStatus: 'passed', now: DAY_1 + 5});

    db.recordCompletedMatch({
      match: {
        id: 'vgc-retire-01',
        ladderId: 'gen9championsvgc2026regmc',
        p1VersionId: fpSub.id,
        p2VersionId: jaxSub.id,
        seed: '1,2,3,4',
        category: 'WW',
        games: [
          {
            outcome: 'W',
            turns: 12,
            endReason: 'normal',
            p1: {peakRam: 900, bankSeconds: 150, meanTurnMillis: 300},
            p2: {peakRam: 950, bankSeconds: 144, meanTurnMillis: 340},
          },
          {
            outcome: 'W',
            turns: 14,
            endReason: 'normal',
            p1: {peakRam: 900, bankSeconds: 148, meanTurnMillis: 300},
            p2: {peakRam: 950, bankSeconds: 140, meanTurnMillis: 340},
          },
        ],
        p1TeamLabel: VGC_FP_LABEL,
        p2TeamLabel: VGC_JAX_LABEL,
        completedAt: DAY_2,
      },
    });

    db.upsertTournament({
      id: '1',
      name: 'Tournament #1: VGC 2026 Reg M-C OTS BO3',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      gamesPerMatchup: 18,
      parallelTables: 4,
      hardware: 'GCP L4 Spot',
      status: 'completed',
      startsAt: DAY_1,
      completedAt: DAY_2,
    });
    db.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: fpAgent.id,
      versionId: fpSub.id,
      seed: 1,
      elo: 1620,
      se: 30,
      points: 12,
      gameWins: 12,
      gameLosses: 6,
      gameTies: 0,
      finalRank: 1,
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('serves identical payloads on <route>.json or <route>/index.json for DB pages', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      for (const stem of [
        '/arena',
        '/arena/ladders/rby',
        '/arena/ladders/vgc',
        '/arena/battles',
        '/arena/tournaments/1',
        '/projects/foul-play',
      ]) {
        const dotJson = await h.getText(`${stem}.json`);
        const indexJson = await h.getText(`${stem}/index.json`);
        expect(dotJson).toBe(indexJson);
        expect(typeof JSON.parse(dotJson)).toBe('object');
      }
    } finally {
      await h.close();
    }
  });

  test('returns 404 for .json or /index.json on static non-DB pages', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      for (const nonDbStem of [
        '/projects',
        '/glossary',
        '/research',
        '/arena/rules',
        '/background',
        '/arena/battles/vgc-retire-01',
      ]) {
        expect(fs.existsSync(path.join(tmpPublic, nonDbStem.slice(1), 'index.json'))).toBe(false);
        expect((await h.getRaw(`${nonDbStem}.json`)).status).toBe(404);
        expect((await h.getRaw(`${nonDbStem}/index.json`)).status).toBe(404);
      }
    } finally {
      await h.close();
    }
  });

  test('blocks teams.json or archive publication while pools ladder is active',
    async () => {
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        expect((await h.getRaw('/arena/ladders/gen9championsvgc2026regmc/teams.json')).status)
          .toBe(404);
        const dummyArchive = path.join(tmpDir, 'source-archive.tar.zst');
        fs.writeFileSync(dummyArchive, 'mock-tar-zst-full-battle-logs', 'utf8');

        await expect(runPkmnCli(
          ['publish-ladder-archive', 'gen9championsvgc2026regmc', dummyArchive],
          {db, publicDir: tmpPublic, now: NOW, log: () => undefined}
        )).rejects.toThrow(/must be settling or archived/);
      } finally {
        await h.close();
      }
    });

  test('serves teams.json once a pools ladder enters settling', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      db.setLadderStatus('gen9championsvgc2026regmc', 'settling', DAY_3);
      expect((await h.getRaw('/arena/ladders/gen9championsvgc2026regmc/teams.json')).status)
        .toBe(200);
    } finally {
      await h.close();
    }
  });

  test('reveals team labels with authors on /arena/battles.json for settling pools ladders',
    async () => {
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        const fpHash = hashTeam(PACKED_VGC_FP[0]);
        const jaxHash = hashTeam(PACKED_VGC_JAX[0]);
        db.setLadderStatus('gen9championsvgc2026regmc', 'settling', DAY_3);

        const settlingBattlesJson = await h.getJson<{
          recentMatches: Array<{
            p1: {teamLabel?: string; teamAuthor?: string};
            p2: {teamLabel?: string; teamAuthor?: string};
          }>;
        }>('/arena/battles.json');
        expect(settlingBattlesJson.recentMatches[0].p1.teamLabel).toBe(`P1:${fpHash}`);
        expect(settlingBattlesJson.recentMatches[0].p1.teamAuthor).toBe('Foul Play');
        expect(settlingBattlesJson.recentMatches[0].p2.teamLabel).toBe(jaxHash);
        expect(settlingBattlesJson.recentMatches[0].p2.teamAuthor).toBe('Jaxcalibur');
      } finally {
        await h.close();
      }
    });

  test('links log archive on /arena/ladders/:id/ once a pools ladder is settling', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      db.setLadderStatus('gen9championsvgc2026regmc', 'settling', DAY_3);
      const dummyArchive = path.join(tmpDir, 'source-archive.tar.zst');
      fs.writeFileSync(dummyArchive, 'mock-tar-zst-full-battle-logs', 'utf8');
      await runPkmnCli(
        ['publish-ladder-archive', 'gen9championsvgc2026regmc', dummyArchive],
        {db, publicDir: tmpPublic, now: DAY_3, log: () => undefined}
      );

      const ladderHtml = await h.getText('/arena/ladders/gen9championsvgc2026regmc/');
      expect(ladderHtml).toContain('gen9championsvgc2026regmc-logs.tar.zst');
    } finally {
      await h.close();
    }
  });

  test('rejects full log archive publication on non-pools ladders even after retirement',
    async () => {
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        db.setLadderStatus('gen1ou20261109', 'archived', NOW);
        const dummyArchive = path.join(tmpDir, 'source-archive.tar.zst');
        fs.writeFileSync(dummyArchive, 'mock-tar-zst-full-battle-logs', 'utf8');

        await expect(runPkmnCli(
          ['publish-ladder-archive', 'gen1ou20261109', dummyArchive],
          {db, publicDir: tmpPublic, now: NOW, log: () => undefined}
        )).rejects.toThrow(/team-pool \(pools\)/);
        expect((await h.getRaw('/arena/ladders/gen1ou20261109/teams.json')).status).toBe(404);
      } finally {
        await h.close();
      }
    });

  test('publishes teams.json plus log archives once a pools ladder is archived', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const fpHash = hashTeam(PACKED_VGC_FP[0]);
      const jaxHash = hashTeam(PACKED_VGC_JAX[0]);

      // Before archival: public battles JSON/HTML redact hashes and authors.
      const activeBattlesJson = await h.getJson<{
        recentMatches: Array<{
          p1: {teamLabel?: string; teamAuthor?: string};
          p2: {teamLabel?: string; teamAuthor?: string};
        }>;
      }>('/arena/battles.json');
      expect(activeBattlesJson.recentMatches[0].p1.teamLabel).toBe('P1');
      expect(activeBattlesJson.recentMatches[0].p1.teamAuthor).toBeUndefined();
      expect(activeBattlesJson.recentMatches[0].p2.teamLabel).toBeUndefined();
      expect(activeBattlesJson.recentMatches[0].p2.teamAuthor).toBeUndefined();
      const activeHtml = await h.getText('/arena/battles/');
      expect(activeHtml).toContain('Team: P1 Known');
      expect(activeHtml).toContain('Team: P2 Known');
      expect(activeHtml).not.toContain(fpHash);
      expect(activeHtml).not.toContain(jaxHash);

      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', NOW);
      const dummyArchive = path.join(tmpDir, 'source-archive.tar.zst');
      fs.writeFileSync(dummyArchive, 'mock-tar-zst-full-battle-logs', 'utf8');

      await runPkmnCli(
        ['publish-tournament-archive', '1', dummyArchive],
        {db, publicDir: tmpPublic, now: NOW, log: () => undefined}
      );
      await runPkmnCli(
        ['publish-ladder-archive', 'gen9championsvgc2026regmc', dummyArchive],
        {db, publicDir: tmpPublic, now: NOW, log: () => undefined}
      );

      // After archival: public battles JSON/HTML reveal hashes and project names.
      const archivedBattlesJson = await h.getJson<{
        recentMatches: Array<{
          p1: {teamLabel?: string; teamAuthor?: string};
          p2: {teamLabel?: string; teamAuthor?: string};
        }>;
      }>('/arena/battles.json');
      expect(archivedBattlesJson.recentMatches[0].p1.teamLabel).toBe(VGC_FP_LABEL);
      expect(archivedBattlesJson.recentMatches[0].p1.teamAuthor).toBe('Foul Play');
      expect(archivedBattlesJson.recentMatches[0].p2.teamLabel).toBe(VGC_JAX_LABEL);
      expect(archivedBattlesJson.recentMatches[0].p2.teamAuthor).toBe('Jaxcalibur');

      const archivedHtml = await h.getText('/arena/battles/');
      expect(archivedHtml).toMatch(
        new RegExp(
          '<span>P1 (?:<strong>)?Foul Play(?:</strong>)? · ' +
          `<span title="[^"]*">Team: Foul Play <code>${fpHash}</code></span>`
        )
      );
      expect(archivedHtml).toMatch(
        new RegExp(
          '<span>P2 (?:<strong>)?Jaxcalibur(?:</strong>)? · ' +
          `<span title="[^"]*">Team: Jaxcalibur <code>${jaxHash}</code></span>`
        )
      );
      const archivedBody = archivedHtml.split('<script')[0];
      expect(archivedBody).not.toContain('Team: P1 Known');
      expect(archivedBody).not.toContain('Team: P2 Known');

      const teamsDoc = await h.getJson<{
        ladderId: string;
        entrants: Array<{
          slug: string;
          teams: Array<{index: number; hash: string; packed: string; paste: string}>;
        }>;
      }>('/arena/ladders/gen9championsvgc2026regmc/teams.json');
      expect(teamsDoc.ladderId).toBe('gen9championsvgc2026regmc');
      expect(teamsDoc.entrants.map(r => r.slug)).toEqual(['foul-play', 'jaxcalibur']);
      expect(teamsDoc.entrants[0].teams).toHaveLength(20);
      expect(teamsDoc.entrants[0].teams[0].hash).toBe(hashTeam(PACKED_VGC_FP[0]));

      const vgcLadderJson = await h.getJson<{archiveHref?: string; teamsHref?: string}>(
        '/arena/ladders/gen9championsvgc2026regmc/index.json'
      );
      expect(vgcLadderJson.archiveHref).toBe(
        '/arena/ladders/gen9championsvgc2026regmc/gen9championsvgc2026regmc-logs.tar.zst'
      );
      expect(vgcLadderJson.teamsHref).toBe(
        '/arena/ladders/gen9championsvgc2026regmc/teams.json'
      );

      const tour1Json = await h.getJson<{archiveHref?: string}>(
        '/arena/tournaments/1/index.json'
      );
      expect(tour1Json.archiveHref).toBe('/arena/tournaments/1/1-replays.tar.zst');
    } finally {
      await h.close();
    }
  });

  test('publishes log archives on active random ladders via publish-ladder-archive', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const dummyArchive = path.join(tmpDir, 'rand-archive.tar.zst');
      fs.writeFileSync(dummyArchive, 'mock-tar-zst-rand-battle-logs', 'utf8');

      await runPkmnCli(
        ['publish-ladder-archive', 'gen9randombattle20261109', dummyArchive],
        {db, publicDir: tmpPublic, now: NOW, log: () => undefined}
      );

      const randJson = await h.getJson<{archiveHref?: string; teamsHref?: string}>(
        '/arena/ladders/rand/index.json'
      );
      expect(randJson.archiveHref).toBe(
        '/arena/ladders/gen9randombattle20261109/gen9randombattle20261109-logs.tar.zst'
      );
      expect(randJson.teamsHref).toBeUndefined();

      const randHtml = await h.getText('/arena/ladders/rand/');
      expect(randHtml).toContain('Data:');
      expect(randHtml).toContain('gen9randombattle20261109-logs.tar.zst');
      expect(randHtml).not.toContain('index.json');
    } finally {
      await h.close();
    }
  });

  test('renders live battle viewer on /arena/battles/ during a random ladder match', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      h.arenaHandle.setLiveState({
        stale: false,
        updatedAt: NOW,
        live: {
          heartbeatSeq: 9,
          matchId: 'gen9randombattle-0000100',
          ladderId: 'gen9randombattle20261109',
          slot: 'rand',
          format: 'gen9randombattle',
          game: 1,
          turn: 4,
          activeSlot: 'p1',
          turnStartedAt: NOW - 2,
          turnBudgetSeconds: 140,
          incrementSeconds: 5,
          viewer: {
            lines: [
              '|player|p1|Foul Play|1',
              '|player|p2|Jaxcalibur|2',
              '|gametype|singles',
              '|gen|9',
              '|tier|[Gen 9] Random Battle',
              '|start',
              '|turn|4',
            ],
          },
          p1: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 140,
            lastTurnMillis: 220,
            meanTurnMillis: 215,
            ram: 640,
          },
          p2: {
            slug: 'jaxcalibur',
            name: 'Jaxcalibur',
            version: '1.0.0',
            bankSeconds: 138,
            lastTurnMillis: 250,
            meanTurnMillis: 245,
            ram: 900,
          },
        },
      });

      const html = await h.getText('/arena/battles/');
      expect(html).toContain('class="battle-viewer-wrap" id="battle-viewer-wrap"');
      expect(html).toContain('id="ps-viewer-frame"');
      expect(html).not.toContain('battle-viewer-bar');
      expect(html).toContain('gen9randombattle-0000100');
    } finally {
      await h.close();
    }
  });

  test('renders inline replay slot for completed random ladder battles', async () => {
    const fpVer = db.getAgentLadderProfileEntries(
      db.getAgentBySlug('foul-play')!.id,
      'gen1ou20261109'
    )[0].versionId;
    const jaxVer = db.getAgentLadderProfileEntries(
      db.getAgentBySlug('jaxcalibur')!.id,
      'gen1ou20261109'
    )[0].versionId;
    playMatch(db, 'gen9randombattle20261109', fpVer, jaxVer, 'W', 'L', NOW + 50);
    const recent = db.getRecentMatches(1)[0];
    const randDir = path.join(tmpPublic, 'arena', 'ladders', 'gen9randombattle20261109');
    fs.mkdirSync(randDir, {recursive: true});
    fs.writeFileSync(
      path.join(randDir, `${recent.id}a.log.json`),
      JSON.stringify({
        seed: '1,2,3,4',
        log: [
          '|player|p1|Foul Play|1',
          '|player|p2|Jaxcalibur|2',
          '|split|p1',
          '|switch|p1a: Pikachu|Pikachu, L80|210/210',
          '|switch|p1a: Pikachu|Pikachu, L80|100/100',
          '|split|p2',
          '|switch|p2a: Charizard|Charizard, L80|250/250',
          '|switch|p2a: Charizard|Charizard, L80|100/100',
          '|win|Foul Play',
        ],
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(randDir, `${recent.id}b.log.json`),
      JSON.stringify({seed: '1,2,3,4', log: ['|win|Jaxcalibur']}) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(randDir, 'gen9randombattle20261109-logs.tar.zst'),
      Buffer.from('zst'),
      'utf8'
    );

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 60});
    try {
      const html = await h.getText('/arena/battles/');
      expect(html).toContain(`data-match-id="${recent.id}"`);
      expect(html).toContain(
        `data-g1-log="/arena/ladders/gen9randombattle20261109/${recent.id}a.log.json"`
      );
      expect(html).toContain(
        `data-g2-log="/arena/ladders/gen9randombattle20261109/${recent.id}b.log.json"`
      );
      expect(html).not.toContain('&#9654; Replay');
      expect(html).not.toContain('<code>.log</code>');
      const rawJson = await h.getJson<{seed: string; log: string[]}>(
        `/arena/ladders/gen9randombattle20261109/${recent.id}a.log.json`
      );
      expect(rawJson.seed).toBe('1,2,3,4');
      expect(rawJson.log).toContain('|win|Foul Play');
      const bothJson = await h.getJson<{
        lines: string[];
        p1Lines: string[];
        p2Lines: string[];
      }>(`/arena/ladders/gen9randombattle20261109/${recent.id}a.log.json?side=both`);
      expect(bothJson.p1Lines).toContain('|switch|p1a: Pikachu|Pikachu, L80|210/210');
      expect(bothJson.p1Lines).toContain('|switch|p2a: Charizard|Charizard, L80|100/100');
      expect(bothJson.p2Lines).toContain('|switch|p1a: Pikachu|Pikachu, L80|100/100');
      expect(bothJson.p2Lines).toContain('|switch|p2a: Charizard|Charizard, L80|250/250');

      const p1Text = await h.getText(
        `/arena/ladders/gen9randombattle20261109/${recent.id}a.log.json?side=p1`
      );
      expect(p1Text).toContain('210/210');
      expect(p1Text).not.toContain('250/250');
      const randLadderHtml = await h.getText('/arena/ladders/rand/');
      const matchupsIdx = randLadderHtml.indexOf('<section id="matchups"');
      const archiveIdx = randLadderHtml.indexOf('gen9randombattle20261109-logs.tar.zst');
      expect(matchupsIdx).toBeGreaterThan(0);
      expect(archiveIdx).toBeGreaterThan(matchupsIdx);
    } finally {
      await h.close();
    }
  });

  test('withholds inline replay log attributes while a pools ladder is active', async () => {
    const vgcMatches = db.getMatchesPage({ladderId: 'gen9championsvgc2026regmc', limit: 5}).matches;
    expect(vgcMatches.length).toBeGreaterThan(0);
    const vgcMatch = vgcMatches[0];
    const vgcDir = path.join(tmpPublic, 'arena', 'ladders', 'gen9championsvgc2026regmc');
    fs.mkdirSync(vgcDir, {recursive: true});
    fs.writeFileSync(
      path.join(vgcDir, `${vgcMatch.id}a.log.json`),
      '{"log":["|win|Foul Play"]}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(vgcDir, `${vgcMatch.id}b.log.json`),
      '{"log":["|win|Jaxcalibur"]}\n',
      'utf8'
    );

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 60});
    try {
      const html = await h.getText('/arena/battles/');
      expect(html).not.toContain(
        `/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}a.log.json`
      );
      expect(
        (await h.getRaw(
          `/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}a.log.json?side=both`
        )).status
      ).toBe(404);
    } finally {
      await h.close();
    }
  });

  test('renders inline replay slot for archived pools ladder battles on battles page', async () => {
    const vgcMatch = db.getMatchesPage({
      ladderId: 'gen9championsvgc2026regmc',
      limit: 1,
    }).matches[0];
    const stagedDir = path.join(
      tmpPublic,
      'arena',
      'ladders',
      '.private',
      'gen9championsvgc2026regmc'
    );
    fs.mkdirSync(stagedDir, {recursive: true});
    fs.writeFileSync(
      path.join(stagedDir, `${vgcMatch.id}a.log.json`),
      JSON.stringify({
        log: [
          '|player|p1|Foul Play|1',
          '|player|p2|Jaxcalibur|2',
          '|gametype|doubles',
          '|gen|9',
          '|tier|[Gen 9 Champions] VGC 2026 Reg M-C',
          '|split|p1',
          '|switch|p1a: Incineroar|Incineroar|202/202',
          '|switch|p1a: Incineroar|Incineroar|100/100',
          '|win|Foul Play',
        ],
        p1team: [{
          species: 'Incineroar',
          item: 'Safety Goggles',
          ability: 'Intimidate',
          moves: ['Flare Blitz', 'Parting Shot', 'Fake Out', 'Knock Off'],
          nature: 'Careful',
          evs: {hp: 32, atk: 4, def: 10, spd: 14, spe: 6},
          level: 50,
          gender: 'M',
        }],
        p2team: [{
          species: 'Ninetales',
          item: 'Choice Specs',
          ability: 'Drought',
          moves: ['Heat Wave', 'Solar Beam', 'Overheat', 'Protect'],
          nature: 'Timid',
          evs: {spa: 32, spe: 32, hp: 2},
          level: 50,
          gender: 'F',
        }],
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(stagedDir, `${vgcMatch.id}b.log.json`),
      '{"log":["|win|Jaxcalibur"]}\n',
      'utf8'
    );

    await runPkmnCli(
      ['set-ladder-status', 'gen9championsvgc2026regmc', 'archived'],
      {db, publicDir: tmpPublic, now: NOW + 10, log: () => undefined}
    );

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 60});
    try {
      const html = await h.getText('/arena/battles/');
      expect(html).toContain(`data-match-id="${vgcMatch.id}"`);
      expect(html).toContain(
        `data-g1-log="/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}a.log.json"`
      );
      expect(html).toContain(
        `data-g2-log="/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}b.log.json"`
      );
      const bothJson = await h.getJson<{
        lines: string[];
        p1Lines: string[];
        p2Lines: string[];
        p1Pokemon?: Array<{ident: string; item: string; moves: string[]; stats: {spe: number}}>;
        p2Pokemon?: Array<{ident: string; item: string; moves: string[]; stats: {spe: number}}>;
      }>(
        `/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}a.log.json?side=both`
      );
      expect(bothJson.p1Lines).toContain('|switch|p1a: Incineroar|Incineroar|202/202');
      expect(bothJson.p2Lines).toContain('|switch|p1a: Incineroar|Incineroar|100/100');
      expect(bothJson.p1Pokemon?.[0]).toMatchObject({
        ident: 'p1: Incineroar',
        item: 'safetygoggles',
        moves: ['flareblitz', 'partingshot', 'fakeout', 'knockoff'],
        stats: {spe: 86},
      });
      expect(bothJson.p2Pokemon?.[0]).toMatchObject({
        ident: 'p2: Ninetales',
        item: 'choicespecs',
        moves: ['heatwave', 'solarbeam', 'overheat', 'protect'],
      });
    } finally {
      await h.close();
    }
  });

  test('renders inline replay slot for archived pools ladder battles on agent profiles',
    async () => {
      const vgcMatch = db.getMatchesPage({
        ladderId: 'gen9championsvgc2026regmc',
        limit: 1,
      }).matches[0];
      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', NOW + 10);
      const vgcDir = path.join(tmpPublic, 'arena', 'ladders', 'gen9championsvgc2026regmc');
      fs.mkdirSync(vgcDir, {recursive: true});
      fs.writeFileSync(
        path.join(vgcDir, `${vgcMatch.id}a.log.json`),
        '{"log":["|win|Foul Play"]}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(vgcDir, `${vgcMatch.id}b.log.json`),
        '{"log":["|win|Jaxcalibur"]}\n',
        'utf8'
      );

      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 60});
      try {
        const vgcPane = await h.getJson<{matchesPaneHtml: string}>(
          `/projects/${vgcMatch.p1.slug}/ladders/gen9championsvgc2026regmc.json`
        );
        expect(vgcPane.matchesPaneHtml).toContain(
          `data-g1-log="/arena/ladders/gen9championsvgc2026regmc/${vgcMatch.id}a.log.json"`
        );
      } finally {
        await h.close();
      }
    });

  test('freezes profile version tenure at archivedAt on archived ladders', async () => {
    const archivedAt = NOW + 10;
    db.setLadderStatus('gen9championsvgc2026regmc', 'archived', archivedAt);
    const fpId = db.getAgentBySlug('foul-play')!.id;
    const vgcEntries = db.getAgentLadderProfileEntries(fpId, 'gen9championsvgc2026regmc');
    const expectedDays = Math.max(0, Math.floor((archivedAt - vgcEntries[0].startedAt) / 86400));

    // Render 45 days after archival: tenure stays frozen at archivedAt even if retired_at is null.
    db.db.prepare(
      "UPDATE ladder_entries SET role = 'champion', retired_at = NULL " +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run('gen9championsvgc2026regmc', vgcEntries[0].versionId);

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: archivedAt + 45 * 86400});
    try {
      const vgcPane = await h.getJson<{versionsPaneHtml: string}>(
        '/projects/foul-play/ladders/gen9championsvgc2026regmc.json'
      );
      expect(vgcPane.versionsPaneHtml).toContain('Archived ');
      expect(vgcPane.versionsPaneHtml).toContain(`${expectedDays}d on ladder`);
      expect(vgcPane.versionsPaneHtml).not.toContain(`${expectedDays + 45}d on ladder`);
    } finally {
      await h.close();
    }
  });

  test('marks at most one Best entry per agent on archived ladders with frozen ranks', async () => {
    const existing = db.getLeaderboardEntries('gen1ou20261109');
    const v1 = existing.find(e => e.agentSlug === 'foul-play')!.versionId;
    const opp = existing.find(e => e.agentSlug !== 'foul-play')!.versionId;
    db.db.prepare(
      'UPDATE ladder_entries SET matches = 30, elo = 1900, se = 20, ' +
      "ranked_at = ?, role = 'retired', retired_at = ? WHERE ladder_id = ? AND version_id = ?"
    ).run(DAY_1 + 100, DAY_1 + 200, 'gen1ou20261109', v1);
    const v2 = createVersionAndPassSmoke(
      db, 'foul-play', '1.9.0', ['gen1ou20261109'], NOW + 15 * 86400
    );
    db.setLadderStatus('gen1ou20261109', 'archived', NOW + 16 * 86400);
    // Simulate retired v1 outranking frozen-ranked v2 in Elo on an archived season.
    db.db.prepare(
      'UPDATE ladder_entries SET rank_current = NULL WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', v1);
    db.db.prepare(
      'UPDATE ladder_entries SET matches = 30, elo = 1750, se = 20, ' +
      'rank_current = 1 WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', v2);
    db.db.prepare(
      'UPDATE ladder_entries SET matches = 30, elo = 1700, se = 20, ' +
      'rank_current = 2 WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', opp);

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 17 * 86400});
    try {
      const html = await h.getText('/arena/ladders/gen1ou20261109/');
      const bestRows = [...html.matchAll(/<tr[^>]*data-best="true"[^>]*>[\s\S]*?<\/tr>/g)]
        .map(m => m[0])
        .filter(r => r.includes('Foul Play'));
      expect(bestRows).toHaveLength(1);
      expect(bestRows[0]).toContain('1.9.0');

      const bestMatchups =
        /<section id="matchups">[\s\S]*?data-mode="best"[^>]*>([\s\S]*?)<\/table>/.exec(html)![1];
      expect(bestMatchups).toContain('Foul Play 1.9.0');
      expect(bestMatchups).not.toContain('Foul Play 1.0.0');
    } finally {
      await h.close();
    }
  });

  test('retains slot filter on battles page when all ladders in a slot are archived', async () => {
    db.setLadderStatus('gen9championsvgc2026regmc', 'archived', NOW + 10);
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 60});
    try {
      const html = await h.getText('/arena/battles/');
      expect(html).toContain('id="bf-vgc"');
    } finally {
      await h.close();
    }
  });

  test('emits canonical URLs with ETag caching headers across dynamic SSR routes', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const routes = [
        {path: '/arena/', canonical: 'https://pkmn.ai/arena/', title: 'Arena | pkmn.ai'},
        {
          path: '/arena/ladders/rby/',
          canonical: 'https://pkmn.ai/arena/ladders/rby/',
          title: 'Arena — RBY | pkmn.ai',
        },
        {
          path: '/arena/battles/',
          canonical: 'https://pkmn.ai/arena/battles/',
          title: 'Arena — Battles | pkmn.ai',
        },
        {
          path: '/projects/',
          canonical: 'https://pkmn.ai/projects/',
          title: 'Projects | pkmn.ai',
        },
        {
          path: '/projects/foul-play/',
          canonical: 'https://pkmn.ai/projects/foul-play/',
          title: 'Foul Play | pkmn.ai',
        },
      ];
      const seenDescriptions = new Set<string>();
      for (const route of routes) {
        const res = await fetch(`${h.baseUrl}${route.path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-cache');
        expect(res.headers.get('etag')).toBeTruthy();
        const html = await res.text();
        expect(html).toContain(`<title>${route.title}</title>`);
        expect(html).toContain(`<link rel="canonical" href="${route.canonical}">`);
        const descMatch = /<meta name="description" content="([^"]+)">/.exec(html);
        expect(descMatch).not.toBeNull();
        expect(descMatch![1]).not.toBe('The home of competitive Pokémon artificial intelligence');
        seenDescriptions.add(descMatch![1]);
      }
      expect(seenDescriptions.size).toBe(routes.length);
    } finally {
      await h.close();
    }
  });

  test('emits Schema.org JSON-LD on /arena/, /arena/battles/, and /projects/', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      for (const route of [
        {
          path: '/arena/',
          url: 'https://pkmn.ai/arena/',
          type: 'CollectionPage',
          keyword: 'Pokémon ladder AI',
        },
        {
          path: '/arena/battles/',
          url: 'https://pkmn.ai/arena/battles/',
          type: 'WebPage',
          keyword: 'Pokémon battle AI',
        },
        {
          path: '/projects/',
          url: 'https://pkmn.ai/projects/',
          type: 'CollectionPage',
          keyword: 'Pokémon battle AI',
        },
      ]) {
        const html = await h.getText(route.path);
        const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
        expect(ldMatch).not.toBeNull();
        const ld = JSON.parse(ldMatch![1]) as {'@type': string; url: string; keywords?: string[]};
        expect(ld['@type']).toBe(route.type);
        expect(ld.url).toBe(route.url);
        expect(ld.keywords).toContain(route.keyword);
      }
    } finally {
      await h.close();
    }
  });

  const extractMetaDesc = (html: string) =>
    /<meta name="description" content="([^"]+)">/.exec(html)?.[1];

  const setFoulPlayEntry = (ladderId: string, elo: number, rank?: number) => {
    forceLadderActive(db, ladderId);
    const row = db.db.prepare(
      'SELECT av.id FROM agent_versions av ' +
      "JOIN agents a ON a.id = av.agent_id WHERE a.slug = 'foul-play'"
    ).get() as {id: number};
    db.db.prepare(`
      INSERT INTO ladder_entries (
        ladder_id, version_id, role, elo, se, rank_current, ranked_at, matches
      )
      VALUES (?, ?, 'champion', ?, ?, ?, ?, 20)
      ON CONFLICT(ladder_id, version_id) DO UPDATE SET
        role = 'champion',
        elo = excluded.elo,
        se = excluded.se,
        rank_current = excluded.rank_current,
        ranked_at = excluded.ranked_at,
        matches = excluded.matches
    `).run(ladderId, row.id, elo, rank ? 20 : 80, rank ?? null, rank ? DAY_1 + 10 : null);
  };

  test('emits active ranked ladder meta description with leader', async () => {
    setFoulPlayEntry('gen9championsvgc2026regmc', 1720, 1);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/arena/ladders/vgc/'));
      expect(desc).toContain('Live standings in the [Gen 9 Champions] VGC 2026 Reg M-C');
      expect(desc).toContain('1 ranked agent led by Foul Play (1720 Elo)');
    } finally {
      await h.close();
    }
  });

  test('emits active unranked ladder meta description without leader', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/arena/ladders/rby/'));
      expect(desc).toBe(
        'Live standings, ratings, and match history from the RBY ([Gen 1] OU) ' +
        'competitive Pokémon AI ladder for Pokémon Showdown bots on pkmn.ai.'
      );
    } finally {
      await h.close();
    }
  });

  test('emits upcoming ladder meta description', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/arena/ladders/adv/'));
      expect(desc).toContain(
        'Upcoming ADV ([Gen 3] OU) competitive Pokémon AI ladder for Pokémon Showdown bots'
      );
    } finally {
      await h.close();
    }
  });

  test('emits settling ladder meta description with leader', async () => {
    setFoulPlayEntry('gen9championsvgc2026regmc', 1720, 1);
    db.db.prepare(
      "UPDATE ladders SET status = 'settling' WHERE id = 'gen9championsvgc2026regmc'"
    ).run();
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/arena/ladders/gen9championsvgc2026regmc/'));
      expect(desc).toContain('Settling standings');
      expect(desc).toContain('1 ranked agent led by Foul Play (1720 Elo)');
    } finally {
      await h.close();
    }
  });

  test('emits archived ladder meta description with winner', async () => {
    setFoulPlayEntry('gen9championsvgc2026regmc', 1720, 1);
    db.db.prepare(
      "UPDATE ladders SET status = 'archived', archived_at = ? " +
      "WHERE id = 'gen9championsvgc2026regmc'"
    ).run(DAY_1 + 20);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/arena/ladders/gen9championsvgc2026regmc/'));
      expect(desc).toContain('Final standings');
      expect(desc).toContain('won by Foul Play (1720 Elo)');
    } finally {
      await h.close();
    }
  });

  test('emits agent profile meta description with ranked rating', async () => {
    setFoulPlayEntry('gen9championsvgc2026regmc', 1720, 1);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/projects/foul-play/'));
      expect(desc).toContain(
        'Foul Play — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai:'
      );
      expect(desc).toContain('#1 in VGC (1720 Elo)');
    } finally {
      await h.close();
    }
  });

  test('emits agent profile meta description with provisional rating', async () => {
    setFoulPlayEntry('gen9championsvgc2026regmc', 1610);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/projects/foul-play/'));
      expect(desc).toContain('pkmn.ai: VGC (1610 Elo), with rating history');
    } finally {
      await h.close();
    }
  });

  test('formats 3 active ladders with Oxford comma in profile meta description', async () => {
    setFoulPlayEntry('gen1ou20261109', 1800, 1);
    setFoulPlayEntry('gen3ou20261109', 1750, 2);
    setFoulPlayEntry('gen9ou20261109', 1700, 3);
    db.db.prepare(
      "UPDATE ladder_entries SET matches = 0 WHERE ladder_id = 'gen9championsvgc2026regmc'"
    ).run();
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/projects/foul-play/'));
      expect(desc).toContain(
        '#1 in RBY (1800 Elo), #2 in ADV (1750 Elo), and #3 in SV (1700 Elo), with rating history'
      );
    } finally {
      await h.close();
    }
  });

  test('truncates profile meta description beyond 3 active ladders', async () => {
    setFoulPlayEntry('gen1ou20261109', 1800, 1);
    setFoulPlayEntry('gen3ou20261109', 1750, 2);
    setFoulPlayEntry('gen9ou20261109', 1700, 3);
    setFoulPlayEntry('gen9championsvgc2026regmc', 1650, 4);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/projects/foul-play/'));
      expect(desc).toContain(
        '#1 in RBY (1800 Elo), #2 in ADV (1750 Elo), #3 in SV (1700 Elo) across 4 ladders.'
      );
    } finally {
      await h.close();
    }
  });

  test('emits slot-list profile meta description when only archived ladders exist', async () => {
    db.db.prepare("UPDATE ladders SET status = 'archived', archived_at = ?").run(DAY_1 + 20);
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const desc = extractMetaDesc(await h.getText('/projects/foul-play/'));
      expect(desc).toContain('across RBY and VGC ladders, with rating history');
    } finally {
      await h.close();
    }
  });

  test('serves /sitemap.xml with canonical public URLs excluding private/WIP routes', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const smRes = await fetch(`${h.baseUrl}/sitemap.xml`);
      expect(smRes.status).toBe(200);
      expect(smRes.headers.get('content-type')).toBe('application/xml; charset=utf-8');
      expect(smRes.headers.get('etag')).toBeTruthy();
      const smXml = await smRes.text();
      expect(smXml).toContain('<url><loc>https://pkmn.ai/</loc></url>');
      expect(smXml).toContain('<url><loc>https://pkmn.ai/arena/</loc></url>');
      expect(smXml).toContain('<url><loc>https://pkmn.ai/arena/ladders/rby/</loc></url>');
      expect(smXml).toContain('<url><loc>https://pkmn.ai/projects/foul-play/</loc></url>');
      expect(smXml).toContain('<url><loc>https://pkmn.ai/concepts/variants/</loc></url>');
      expect(smXml).not.toContain('/background/');
      expect(smXml).not.toContain('/concepts/baselines/');
      expect(smXml).not.toContain('/wiki/');
      expect(smXml).not.toContain('/admin');
      expect(smXml).not.toContain('/account');
    } finally {
      await h.close();
    }
  });

  test('excludes disabled agents while including tournaments or archived ladders in /sitemap.xml',
    async () => {
      db.db.prepare("UPDATE agents SET status = 'disabled' WHERE slug = 'metamon'").run();
      db.db.prepare(
        `INSERT INTO ladders (id, slot, name, format, version, team, status, min, teams, created_at)
         VALUES ('gen1ou20250101', 'rby', 'RBY (2025)', 'gen1ou', '0.11.0', 'harvested',
           'archived', 2, 0, 1700000000)`
      ).run();
      db.db.prepare(
        `INSERT INTO tournaments (
          id, name, format, version, team, games_per_matchup, parallel_tables,
          hardware, status, starts_at
        ) VALUES ('2026-test-cup', 'Test Cup', 'gen1ou', '0.11.0', 'harvested',
          10, 2, 'NVIDIA L4', 'completed', 1700000000)`
      ).run();
      const h = await startRenderHarness({db, publicDir: tmpPublic});
      try {
        const smXml = await h.getText('/sitemap.xml');
        expect(smXml).not.toContain('/projects/metamon/');
        expect(smXml).toContain('<url><loc>https://pkmn.ai/arena/ladders/gen1ou20250101/</loc></url>');
        expect(smXml).toContain(
          '<url><loc>https://pkmn.ai/arena/tournaments/2026-test-cup/</loc></url>'
        );
      } finally {
        await h.close();
        db.db.prepare("UPDATE agents SET status = 'qualified' WHERE slug = 'metamon'").run();
        db.db.prepare("DELETE FROM ladders WHERE id = 'gen1ou20250101'").run();
        db.db.prepare("DELETE FROM tournaments WHERE id = '2026-test-cup'").run();
      }
    });

  test('renders opponent filter controls on agent profile pages', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic});
    try {
      const html = await h.getText('/projects/foul-play/');
      expect(html).toContain('id="opp-select"');
      const vgcPane = await h.getJson<{
        clientData: {oppOptionsHtml: string};
        matchupsPaneHtml: string;
        matchesPaneHtml: string;
      }>('/projects/foul-play/ladders/vgc.json');
      expect(vgcPane.clientData.oppOptionsHtml).toContain('Jaxcalibur (1)</option>');
      expect(vgcPane.matchupsPaneHtml).toContain('class="opp-row" data-opp="jaxcalibur"');
      expect(vgcPane.matchesPaneHtml).toContain(
        'class="battle-row" data-ver="1.0.0" data-opp="jaxcalibur" ' +
          'tabindex="0" aria-expanded="false"'
      );
    } finally {
      await h.close();
    }
  });

  test('persists tournament viewer playback speed in localStorage', () => {
    const bridgeSrc = fs.readFileSync(root('static', 'ui', 'viewer-bridge.ts'), 'utf8');
    const tourClientSrc = fs.readFileSync(root('static', 'ui', 'client-tournament.ts'), 'utf8');
    expect(bridgeSrc).toContain('pkmn-viewer-speed');
    expect(bridgeSrc).toContain("postToFrame(frameEl, {type: 'speed', speed: saved})");
    expect(bridgeSrc).toContain('localStorage.setItem(SPEED_KEY, data.speed)');
    expect(tourClientSrc).toContain("from './viewer-bridge'");
    expect(tourClientSrc).toContain('viewer.syncFramePrefs(frame)');
  });

  test('viewer bridge pings pre-mounted iframes to recover from deferred script ready race', () => {
    const bridgeSrc = fs.readFileSync(root('static', 'ui', 'viewer-bridge.ts'), 'utf8');
    const viewerSrc = fs.readFileSync(root('static', 'ui', 'viewer.ts'), 'utf8');
    expect(bridgeSrc).toContain("postToFrame(frame, {type: 'ping'})");
    expect(viewerSrc).toContain("if (msg.type === 'ping')");
    expect(viewerSrc).toContain("if (viewerBooted) notifyApp({type: 'ready'})");
  });

  const seedPaginatedHistory = () => {
    const jaxId = db.getAgentBySlug('jaxcalibur')!.id;
    const jaxVer = db.getAgentLadderProfileEntries(jaxId, 'gen1ou20261109')[0].versionId;
    for (let i = 1; i <= 28; i++) {
      db.db.prepare("UPDATE ladder_entries SET role = 'retired'").run();
      db.refundCooldown('foul-play', DAY_1 + i * 10);
      const vId = createVersionAndPassSmoke(
        db,
        'foul-play',
        `2.0.${i}`,
        ['gen1ou20261109'],
        DAY_1 + i * 10
      );
      playMatch(db, 'gen1ou20261109', vId, jaxVer, 'W', 'L', NOW + i);
    }
    db.db.prepare(
      "UPDATE ladder_entries SET role = 'challenger' WHERE ladder_id = 'gen1ou20261109'"
    ).run();
  };

  test('paginates ladder standings, battles, and profile version/match tables at 25 rows',
    async () => {
      seedPaginatedHistory();
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 100});
      try {
        const ladderHtml = await h.getText('/arena/ladders/rby/');
        expect(ladderHtml).toContain('id="standings-pager"');
        expect(ladderHtml).toContain('Page 1 of 2 (');

        const battlesHtml = await h.getText('/arena/battles/');
        expect(battlesHtml).toContain('id="battles-pager"');
        expect(battlesHtml).toContain('Page 1 of 2 (');

        const profileHtml = await h.getText('/projects/foul-play/');
        expect(profileHtml).toContain('aria-label="Versions pagination"');
        expect(profileHtml).toContain('Page 1 of 2 (29 versions)');
        expect(profileHtml).toContain('aria-label="Matches pagination"');
        expect(profileHtml).toContain('Page 1 of 2 (28 matches)');
      } finally {
        await h.close();
      }
    });

  test('omits tournament winner in /arena.json while status is running', async () => {
    const fpVer = db.getVersionBySlugAndLabel('foul-play', '1.0.0')!;
    db.upsertTournament({
      id: '2',
      name: 'Tournament #2: Live SV OU',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 10,
      parallelTables: 2,
      hardware: 'GCP L4 Spot',
      status: 'running',
      startsAt: DAY_2,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: fpVer.agentId,
      versionId: fpVer.id,
      seed: 1,
      elo: 1610,
      se: 40,
      points: 4,
      gameWins: 4,
      gameLosses: 0,
      gameTies: 0,
    });
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const doc = JSON.parse(await h.getText('/arena.json')) as {
        tournaments: Array<{id: string; status: string; winner?: unknown}>;
      };
      const completed = doc.tournaments.find(t => t.id === '1')!;
      const running = doc.tournaments.find(t => t.id === '2')!;
      expect(completed.status).toBe('completed');
      expect(completed.winner).toBeDefined();
      expect(running.status).toBe('running');
      expect(running.winner).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  test('preserves quarantined opponent matches in profile oppCounts', async () => {
    db.quarantineVersion('jaxcalibur', '1.0.0', 'crash', NOW + 5);

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW + 10});
    try {
      const vgcPane = await h.getJson<{
        clientData: {oppOptionsHtml: string; oppCounts: Record<string, Record<string, number>>};
      }>('/projects/foul-play/ladders/vgc.json');
      expect(vgcPane.clientData.oppOptionsHtml).toContain('Jaxcalibur (1)');
      expect(vgcPane.clientData.oppCounts.all.jaxcalibur).toBe(1);
    } finally {
      await h.close();
    }
  });

  test('caps initial tournament SSR games table at 25 rows with full pager total', async () => {
    const fpVer = db.getVersionsForAgent(db.getAgentBySlug('foul-play')!.id)[0];
    const jaxVer = db.getVersionsForAgent(db.getAgentBySlug('jaxcalibur')!.id)[0];
    db.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: jaxVer.agentId,
      versionId: jaxVer.id,
      seed: 2,
      elo: 1480,
      se: 30,
      points: 10,
      gameWins: 10,
      gameLosses: 20,
      gameTies: 0,
      finalRank: 2,
    });
    for (let i = 1; i <= 30; i++) {
      db.recordCompletedTournamentGame({
        id: `t1-page-${String(i).padStart(2, '0')}`,
        tournamentId: '1',
        stage: 'Round Robin',
        cycle: i,
        matchupGame: i,
        outcome: i % 2 === 0 ? 'W' : 'L',
        p1: {versionId: fpVer.id},
        p2: {versionId: jaxVer.id},
        games: [{gameNumber: 1, seed: `1,2,3,${i}`, outcome: i % 2 === 0 ? 'W' : 'L', turns: 10}],
        completedAt: DAY_2 + i * 60,
      });
    }

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/tournaments/1/');
      expect((html.match(/data-game-id="/g) ?? [])).toHaveLength(25);
      expect(html).toContain('data-game-id="t1-page-30"');
      expect(html).not.toContain('data-game-id="t1-page-01"');
      expect(html).toContain('Page 1 of 2 (30 games)');
    } finally {
      await h.close();
    }
  });

  test('emits nested substructs across ladder, tournament, battles, or profile JSON', async () => {
    const fpVer = db.getVersionsForAgent(db.getAgentBySlug('foul-play')!.id)[0];
    const jaxVer = db.getVersionsForAgent(db.getAgentBySlug('jaxcalibur')!.id)[0];
    db.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: jaxVer.agentId,
      versionId: jaxVer.id,
      seed: 2,
      elo: 1480,
      se: 30,
      points: 6,
      gameWins: 6,
      gameLosses: 12,
      gameTies: 0,
      finalRank: 2,
    });
    db.recordCompletedTournamentGame({
      id: 't1-rr-01',
      tournamentId: '1',
      stage: 'Round Robin',
      cycle: 1,
      matchupGame: 1,
      outcome: 'W',
      p1: {versionId: fpVer.id},
      p2: {versionId: jaxVer.id},
      games: [{gameNumber: 1, seed: '1,2,3,4', outcome: 'W', turns: 9, endReason: 'normal'}],
      completedAt: DAY_2,
    });

    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const ladderDoc = await h.getJson<render.LadderDocument>('/arena/ladders/vgc/index.json');
      expect(ladderDoc.pairings[0].low.slug).toBe('foul-play');
      expect(ladderDoc.pairings[0].high.slug).toBe('jaxcalibur');

      const tourDoc = await h.getJson<arena.TournamentDocument>('/arena/tournaments/1/index.json');
      expect(tourDoc.crosstable[0].low).toMatchObject({slug: 'foul-play', wins: 1});
      expect(tourDoc.crosstable[0].high).toMatchObject({slug: 'jaxcalibur', wins: 0});

      const battlesDoc = await h.getJson<arena.LiveDocument>('/arena/battles.json');
      expect(battlesDoc.recentMatches[0].p1.meanTurnMillis).toBe(300);
      expect(battlesDoc.recentMatches[0].games).toHaveLength(2);
      expect(battlesDoc.recentMatches[0].games[0].gameNumber).toBe(1);
      expect(battlesDoc.recentMatches[0].games[1].gameNumber).toBe(2);

      const profileDoc = await h.getJson<{
        ladders: Array<{
          slot: string;
          stats?: {reign: {top1: {totalSeconds: number}}};
          recentMatches: arena.BattleHistoryEntry[];
        }>;
      }>('/projects/foul-play.json');
      const vgcProfile = profileDoc.ladders.find(l => l.slot === 'vgc')!;
      expect(vgcProfile.stats?.reign.top1.totalSeconds).toBeGreaterThanOrEqual(0);
      expect(vgcProfile.recentMatches[0].games).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  test('renders HP circle indicators with percentage tooltips on /arena/battles/', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      h.arenaHandle.setLiveState({
        stale: false,
        updatedAt: NOW,
        live: {
          heartbeatSeq: 19,
          matchId: 'vgc-0000444',
          ladderId: 'gen9championsvgc2026regmc20261109',
          slot: 'vgc',
          format: 'gen9championsvgc2026regmc',
          game: 2,
          turn: 7,
          activeSlot: 'p1',
          turnStartedAt: NOW - 2,
          turnBudgetSeconds: 140,
          incrementSeconds: 25,
          summaries: [{
            winnerSlot: 'p2',
            turns: 12,
            endReason: 'timeout',
            p1: {
              bankSeconds: 0,
              meanTurnMillis: 1950,
              ram: 840,
              team: 'P1:aabbccddeeff',
              pokemon: [
                {percent: 64, color: 'green'},
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
              ],
            },
            p2: {
              bankSeconds: 132,
              meanTurnMillis: 290,
              ram: 960,
              team: '112233445566',
              pokemon: [
                {percent: 91, color: 'green'},
                {percent: 42, color: 'yellow'},
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
              ],
            },
          }],
          p1: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 142,
            lastTurnMillis: 250,
            meanTurnMillis: 245,
            ram: 860,
            team: '112233445566',
            pokemon: [
              {percent: 98, color: 'green'},
              {percent: 50, color: 'yellow'},
              {percent: 18, color: 'red'},
              {percent: 0, color: 'fainted'},
            ],
          },
          p2: {
            slug: 'jaxcalibur',
            name: 'Jaxcalibur',
            version: '1.0.0',
            bankSeconds: 136,
            lastTurnMillis: 280,
            meanTurnMillis: 275,
            ram: 990,
            team: 'P1:aabbccddeeff',
            pokemon: [
              {percent: 100, color: 'green'},
              {percent: 73, color: 'green'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
          },
        },
      });

      const html = await h.getText('/arena/battles/');
      const g1Pos = html.indexOf('id="live-g1"');
      const g2Pos = html.indexOf('id="slot-p1"');
      expect(g1Pos).toBeGreaterThan(0);
      expect(g1Pos).toBeLessThan(g2Pos);
      expect(html).toContain('12 turns');
      expect(html).toContain('Timeout');
      expect(html).toContain('1950 ms/turn');
      expect(html).toContain('<span>P1 ');
      expect(html).toContain('<span>P2 ');
      expect(html).toContain('class="slot-card paused"');
      expect(html).not.toContain('<span>p1 ');
      expect(html).not.toContain('<span>p2 ');
      expect(html).toMatch(
        /<span[^>]*class="(?:green hp-orb|hp-orb green)"[^>]*title="98%"[^>]*>\u25cf<\/span>/
      );
      expect(html).toMatch(/<span[^>]*class="hp-orb yellow"[^>]*title="50%"[^>]*>\u25cf<\/span>/);
      expect(html).toMatch(/<span[^>]*class="hp-orb red"[^>]*title="18%"[^>]*>\u25cf<\/span>/);
      expect(html).toMatch(
        /<span[^>]*class="(?:fainted hp-orb|hp-orb fainted)"[^>]*title="0%"[^>]*>\u25cf<\/span>/
      );
      expect(html).not.toContain('id="live-hp-pct"');
      expect(html).toContain('id="live-panel-wrap"');
      expect(html).not.toContain('Show HP %');
      expect(html).toMatch(
        /<script defer src="\/assets\/client-battles\.[0-9a-f]{8}\.js"><\/script>/
      );
      expect(bundleClient('client-battles')).toContain('pkmn-live-hp-percent');
      expect(html).toContain('<span class="hp-pct" aria-hidden="true">98%</span>');
      expect(html).toContain('<span class="hp-pct" aria-hidden="true">0%</span>');
      expect(html).not.toContain('orb-svg');

      // Also verify post-match expanded history rows render final HP orbs on battles and profiles
      // when present.
      const rbyId = db.getLadders().find(l => l.slot === 'rby')!.id;
      const v1 = db.getVersionBySlugAndLabel('foul-play', '1.0.0')!.id;
      const v2 = createVersionAndPassSmoke(db, 'metamon', '1.0.0', [rbyId], DAY_1);
      db.recordCompletedMatch({
        match: {
          id: 'gen1ou-0000991',
          ladderId: rbyId,
          p1VersionId: v1,
          p2VersionId: v2,
          seed: '9,8,7,6',
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 41,
              endReason: 'win',
              p1: {
                peakRam: 500, bankSeconds: 140, meanTurnMillis: 150,
                pokemon: [
                  {percent: 87, color: 'green'},
                  {percent: 14, color: 'red'},
                  {percent: 0, color: 'fainted'},
                ],
              },
              p2: {
                peakRam: 480, bankSeconds: 130, meanTurnMillis: 170,
                pokemon: [
                  {percent: 0, color: 'fainted'},
                  {percent: 0, color: 'fainted'},
                  {percent: 0, color: 'fainted'},
                ],
              },
            },
            {
              outcome: 'L',
              turns: 37,
              endReason: 'win',
              p1: {peakRam: 510, bankSeconds: 135, meanTurnMillis: 160},
              p2: {peakRam: 490, bankSeconds: 138, meanTurnMillis: 155},
            },
          ],
          completedAt: NOW + 10,
        },
      });
      const battlesWithOrbs = await h.getText('/arena/battles/');
      expect(battlesWithOrbs).toContain('data-detail-for="gen1ou-0000991"');
      expect(battlesWithOrbs).toContain('class="battle-detail-side"');
      expect(battlesWithOrbs).toContain('<span class="hp-pct" aria-hidden="true">87%</span>');
      expect(battlesWithOrbs).toContain('<span class="hp-pct" aria-hidden="true">14%</span>');

      const profileHtml = await h.getText('/projects/foul-play/');
      expect(profileHtml).toContain('data-detail-for="gen1ou-0000991"');
      expect(profileHtml).toContain('<span class="hp-pct" aria-hidden="true">87%</span>');
      expect(profileHtml).toMatch(
        /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
      );
      expect(bundleClient('client-profile')).toContain('pkmn-live-hp-percent');
    } finally {
      await h.close();
    }
  });

  test('renders Team Preview label on Turn 0 live battles', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const sixFull: arena.PokemonHealth[] = Array.from(
        {length: 6},
        () => ({percent: 100, color: 'green'})
      );
      h.arenaHandle.setLiveState({
        stale: false,
        updatedAt: NOW,
        live: {
          heartbeatSeq: 1,
          matchId: 'vgc-0000445',
          ladderId: 'gen9championsvgc2026regmc20261109',
          slot: 'vgc',
          format: 'gen9championsvgc2026regmc',
          game: 1,
          turn: 0,
          activeSlot: 'p1',
          turnStartedAt: NOW - 1,
          turnBudgetSeconds: 150,
          incrementSeconds: 25,
          p1: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 0,
            meanTurnMillis: 0,
            ram: 780,
            pokemon: sixFull,
          },
          p2: {
            slug: 'jaxcalibur',
            name: 'Jaxcalibur',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 0,
            meanTurnMillis: 0,
            ram: 820,
            pokemon: sixFull,
          },
        },
      });
      const html = await h.getText('/arena/battles/');
      expect(html).toContain('Team Preview');
      expect(
        html.match(/<span[^>]*class="(?:green hp-orb|hp-orb green)"[^>]*title="100%"/g) ?? []
      ).toHaveLength(12);
    } finally {
      await h.close();
    }
  });

  test('rejects encoded parent-traversal tournament log paths with 404', async () => {
    const escapedPath = path.join(tmpPublic, 'arena', 'escaped.log.json');
    fs.mkdirSync(path.dirname(escapedPath), {recursive: true});
    fs.writeFileSync(escapedPath, '{"log":["|turn|1"]}\n');
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const res = await fetch(`${h.baseUrl}/arena/tournaments/%2e%2e/escaped.log.json`);
      expect(res.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  test('rejects tournament log requests for nonexistent tournament ids with 404', async () => {
    const roguePath = path.join(tmpPublic, 'arena', 'tournaments', '999', 'game1.log.json');
    fs.mkdirSync(path.dirname(roguePath), {recursive: true});
    fs.writeFileSync(roguePath, '{"log":["|turn|1"]}\n');
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const res = await fetch(`${h.baseUrl}/arena/tournaments/999/game1.log.json`);
      expect(res.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  test('omits stale BYOT copy from tournament client standings tooltip', async () => {
    const fp = db.getAgentBySlug('foul-play')!;
    const jax = db.getAgentBySlug('jaxcalibur')!;
    const v1 = db.getVersionsForAgent(fp.id)[0].id;
    const v2 = db.getVersionsForAgent(jax.id)[0].id;
    db.upsertTournament({
      id: '31',
      name: 'Scheduled Tour',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'GCP L4 Spot',
      status: 'scheduled',
      startsAt: NOW + 86_400,
    });
    db.upsertTournamentEntrant({tournamentId: '31', agentId: fp.id, versionId: v1, seed: 1});
    db.upsertTournamentEntrant({tournamentId: '31', agentId: jax.id, versionId: v2, seed: 2});
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/tournaments/31/');
      expect(html).not.toContain('BYOT');
      expect(html).toContain('Entrants pagination');
      expect(html).toContain('table-nav-wrap');
      expect(html).toContain('clock-bar');
      expect(html).toContain('scheduled');
    } finally {
      await h.close();
    }
  });

  test('marks upcoming ladder entrant rows with data-active for pagination', async () => {
    const meta = db.getAgentBySlug('metamon')!;
    const sub = db.createSubmission({
      agentId: meta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/meta-1.tar.zst',
      sha256: 'c'.repeat(64),
      ladderIds: ['gen3ou20261109'],
      now: DAY_1,
    });
    db.applySubmissionStatus({
      versionId: sub.id,
      smokeStatus: 'passed',
      now: DAY_1 + 60,
    });
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/ladders/adv/');
      expect(html).toContain('data-active="true"');
    } finally {
      await h.close();
    }
  });

  test('recreates stripped reign tbody inside .table-wrap.reign on profile pages', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/projects/foul-play/');
      expect(html).toMatch(
        /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
      );
      const js = bundleClient('client-profile');
      expect(js).toContain('.table-wrap.reign');
      expect(js).toContain('createElement("tbody")');
    } finally {
      await h.close();
    }
  });

  test('guards profile hash lookups with hasOwnProperty', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/projects/foul-play/');
      expect(html).toMatch(
        /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
      );
      expect(bundleClient('client-profile')).toContain('hasOwnProperty');
    } finally {
      await h.close();
    }
  });

  test('tournament page pauses VGC bank countdown during Team Preview', async () => {
    db.upsertTournament({
      id: '32',
      name: 'VGC Preview Clock Test',
      format: 'gen9doublesou',
      version: '0.11.0',
      rulesJson: JSON.stringify(['VGC Timer']),
      team: 'pools',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'Isolated GCP L4 VMs',
      status: 'running',
      startsAt: NOW - 60,
    });
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/tournaments/32/');
      expect(html).toContain('420s Your Time (90s Team Preview, 55s Move Time)');
      expect(html).toContain('"isVgcTimer":true');
      const tourClientSrc = fs.readFileSync(root('static', 'ui', 'client-tournament.ts'), 'utf8');
      expect(tourClientSrc).toContain('pageInit.isVgcTimer');
      expect(tourClientSrc).toContain('isVgcTimer && (turn === undefined || turn === 0)');
    } finally {
      await h.close();
    }
  });

  test('omits redundant inline Account link on /arena/ hub', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/');
      expect(html).not.toContain('<nav aria-label="Arena">');
      expect(html).not.toContain('<a href="/account/">Account</a>');
      expect(html).toContain('id="account-link"');
    } finally {
      await h.close();
    }
  });

  test('omits viewer iframe src on idle /arena/battles/', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/battles/');
      expect(html).toContain('id="ps-viewer-frame"');
      expect(html).not.toMatch(/<iframe[^>]*id="ps-viewer-frame"[^>]*\bsrc=/);
    } finally {
      await h.close();
    }
  });

  test('omits viewer iframe src on scheduled /arena/tournaments/:id/', async () => {
    db.upsertTournament({
      id: '33',
      name: 'Idle Viewer Tour',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'GCP L4 Spot',
      status: 'scheduled',
      startsAt: NOW + 86_400,
    });
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/arena/tournaments/33/');
      expect(html).toContain('id="ps-viewer-frame"');
      expect(html).not.toMatch(/<iframe[^>]*id="ps-viewer-frame"[^>]*\bsrc=/);
    } finally {
      await h.close();
    }
  });

  test('preserves /arena/battles/ ETag across idle ticks with zero matches', async () => {
    const emptyDb = new Database(':memory:', {now: NOW});
    emptyDb.syncLadders();
    emptyDb.syncProjects();
    let currentNow = NOW;
    const h = await startRenderHarness({
      db: emptyDb,
      publicDir: tmpPublic,
      now: () => currentNow,
    });
    try {
      const first = await h.getRaw('/arena/battles/');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag')!;
      currentNow = NOW + 30;
      const second = await h.getRaw('/arena/battles/', {headers: {'If-None-Match': etag}});
      expect(second.status).toBe(304);
    } finally {
      await h.close();
      emptyDb.close();
    }
  });

  test('reuses unaffected ladder ETag when another ladder records a match', async () => {
    const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
    try {
      const rby1 = await h.getRaw('/arena/ladders/rby/');
      const vgc1 = await h.getRaw('/arena/ladders/vgc/');
      expect(rby1.status).toBe(200);
      expect(vgc1.status).toBe(200);
      const rbyEtag = rby1.headers.get('etag')!;
      const vgcEtag = vgc1.headers.get('etag')!;

      const fp = db.getAgentBySlug('foul-play')!;
      const jax = db.getAgentBySlug('jaxcalibur')!;
      const fpVer = db.getVersionsForAgent(fp.id)[0];
      const jaxVer = db.getVersionsForAgent(jax.id)[0];
      db.recordCompletedMatch({
        match: {
          id: 'vgc-cache-02',
          ladderId: 'gen9championsvgc2026regmc',
          p1VersionId: fpVer.id,
          p2VersionId: jaxVer.id,
          seed: '5,6,7,8',
          category: 'LL',
          games: [
            {
              outcome: 'L',
              turns: 10,
              endReason: 'normal',
              p1: {peakRam: 900, bankSeconds: 150, meanTurnMillis: 120},
              p2: {peakRam: 950, bankSeconds: 140, meanTurnMillis: 130},
            },
            {
              outcome: 'L',
              turns: 11,
              endReason: 'normal',
              p1: {peakRam: 900, bankSeconds: 150, meanTurnMillis: 120},
              p2: {peakRam: 950, bankSeconds: 140, meanTurnMillis: 130},
            },
          ],
          completedAt: NOW - 10,
        },
      });

      const rby2 = await h.getRaw('/arena/ladders/rby/', {headers: {'If-None-Match': rbyEtag}});
      const vgc2 = await h.getRaw('/arena/ladders/vgc/', {headers: {'If-None-Match': vgcEtag}});
      expect(rby2.status).toBe(304);
      expect(vgc2.status).toBe(200);
      expect(vgc2.headers.get('etag')).not.toBe(vgcEtag);
    } finally {
      await h.close();
    }
  });

  test('reuses agent profile ETag when an unrelated ladder records a match', async () => {
    forceLadderActive(db, 'gen9ou20261109');
    const soloDb = new Database(':memory:', {now: DAY_1});
    soloDb.syncLadders(undefined, DAY_1);
    soloDb.syncProjectsFromYaml(
      `${TEST_PROJECTS_YAML}
- name: Solo Agent
  active: 2026
  arena:
    owners:
      solo: solo.777
`,
      path.join(tmpDir, 'avatars'),
      DAY_1
    );
    for (const slug of ['foul-play', 'jaxcalibur', 'solo-agent']) {
      soloDb.setAgentLadders(slug, ALL_SLOTS, DAY_1);
    }
    forceLadderActive(soloDb, 'gen1ou20261109');
    forceLadderActive(soloDb, 'gen9ou20261109');
    const fp = soloDb.getAgentBySlug('foul-play')!;
    const jax = soloDb.getAgentBySlug('jaxcalibur')!;
    const solo = soloDb.getAgentBySlug('solo-agent')!;
    const fpSub = soloDb.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9ou20261109'],
      now: DAY_1,
    });
    const jaxSub = soloDb.createSubmission({
      agentId: jax.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/jax.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen9ou20261109'],
      now: DAY_1,
    });
    const soloSub = soloDb.createSubmission({
      agentId: solo.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/solo.tar.zst',
      sha256: 'c'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: DAY_1,
    });
    soloDb.applySubmissionStatus({versionId: fpSub.id, smokeStatus: 'passed', now: DAY_1 + 5});
    soloDb.applySubmissionStatus({versionId: jaxSub.id, smokeStatus: 'passed', now: DAY_1 + 5});
    soloDb.applySubmissionStatus({versionId: soloSub.id, smokeStatus: 'passed', now: DAY_1 + 5});
    const h = await startRenderHarness({db: soloDb, publicDir: tmpPublic, now: NOW});
    try {
      const first = await h.getRaw('/projects/solo-agent/');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag')!;
      soloDb.recordCompletedMatch({
        match: {
          id: 'sv-unrelated-01',
          ladderId: 'gen9ou20261109',
          p1VersionId: fpSub.id,
          p2VersionId: jaxSub.id,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 15,
              endReason: 'normal',
              p1: {peakRam: 400, bankSeconds: 140, meanTurnMillis: 90},
              p2: {peakRam: 400, bankSeconds: 140, meanTurnMillis: 90},
            },
            {
              outcome: 'W',
              turns: 15,
              endReason: 'normal',
              p1: {peakRam: 400, bankSeconds: 140, meanTurnMillis: 90},
              p2: {peakRam: 400, bankSeconds: 140, meanTurnMillis: 90},
            },
          ],
          completedAt: DAY_1 + 60,
        },
      });
      const second = await h.getRaw('/projects/solo-agent/', {headers: {'If-None-Match': etag}});
      expect(second.status).toBe(304);
    } finally {
      await h.close();
      soloDb.close();
    }
  });

  test('omits profile interactive script when an agent has no participated ladders', async () => {
    const emptyDb = new Database(':memory:', {now: NOW});
    emptyDb.syncLadders(undefined, NOW);
    emptyDb.syncProjectsFromYaml(TEST_PROJECTS_YAML, path.join(tmpDir, 'avatars'), NOW);
    const h = await startRenderHarness({db: emptyDb, publicDir: tmpPublic, now: NOW});
    try {
      const html = await h.getText('/projects/foul-play/');
      expect(html).not.toContain('profileDataMap');
      expect(html).not.toContain('applyStats');
    } finally {
      await h.close();
      emptyDb.close();
    }
  });

  test('matches ladder adjacent LOS on profile when top two agents have zero direct games',
    async () => {
      const losDb = new Database(':memory:', {now: NOW});
      losDb.syncLadders(undefined, NOW);
      syncTestProjects(losDb, path.join(tmpDir, 'avatars'), NOW);
      forceLadderActive(losDb, 'gen1ou20261109');
      const vFp = createVersionAndPassSmoke(losDb, 'foul-play', '1.0.0', ['gen1ou20261109'], DAY_1);
      const vMeta = createVersionAndPassSmoke(losDb, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
      const vJax = createVersionAndPassSmoke(
        losDb, 'jaxcalibur', '1.0.0', ['gen1ou20261109'], DAY_1
      );
      const vAth = createVersionAndPassSmoke(losDb, 'athena', '1.0.0', ['gen1ou20261109'], DAY_1);
      losDb.setLadderAnchor('gen1ou20261109', 'athena', '1.0.0', DAY_1 + 10);

      let ts = DAY_1 + 100;
      for (let i = 0; i < 45; i++) {
        playMatch(losDb, 'gen1ou20261109', vFp, vJax, i < 8 ? 'L' : 'W', i < 18 ? 'L' : 'W', ts++);
        playMatch(losDb, 'gen1ou20261109', vFp, vAth, i < 6 ? 'L' : 'W', i < 14 ? 'L' : 'W', ts++);
        playMatch(
          losDb, 'gen1ou20261109', vMeta, vJax, i < 10 ? 'L' : 'W', i < 22 ? 'L' : 'W', ts++
        );
        playMatch(
          losDb, 'gen1ou20261109', vMeta, vAth, i < 8 ? 'L' : 'W', i < 18 ? 'L' : 'W', ts++
        );
        playMatch(
          losDb,
          'gen1ou20261109',
          vJax,
          vAth,
          i < 10 ? 'L' : 'W',
          i < 18 ? 'L' : 'W',
          ts++
        );
      }

      const allEntries = losDb.getLeaderboardEntries('gen1ou20261109');
      const allPairs = losDb.getPairAggregatesForLadder('gen1ou20261109');
      const fpAgent = losDb.getAgentBySlug('foul-play')!;
      const partialPairs = losDb.getPairAggregatesForAgentOnLadder('gen1ou20261109', fpAgent.id);
      const trueLos = render.computeAdjacentLosMap(allEntries, allPairs, 'active').get(vFp)!;
      const partialLos = render.computeAdjacentLosMap(allEntries, partialPairs, 'active').get(vFp)!;
      expect(Math.abs(trueLos - partialLos)).toBeGreaterThan(0.01);

      const h = await startRenderHarness({db: losDb, publicDir: tmpPublic, now: ts + 60});
      try {
        const profileHtml = await h.getText('/projects/foul-play/');
        expect(profileHtml).toContain(`LOS ${(trueLos * 100).toFixed(1)}% vs. #2`);
      } finally {
        await h.close();
        losDb.close();
      }
    });

  test('renders W-T-L breakdown tooltips across ladder and profile surfaces', async () => {
    expect(render.formatMatchRecordTooltip({ww: 80, wt: 20, split: 400, tl: 5, ll: 15})).toBe(
      '520 matches (W: 80 WW, 20 WT/TW · T: 400 WL/LW/TT · L: 15 LL, 5 TL/LT)'
    );
    expect(render.formatMatchRecordTooltip({ww: 1, wt: 0, split: 0, tl: 0, ll: 0})).toBe(
      '1 match (W: 1 WW, 0 WT/TW · T: 0 WL/LW/TT · L: 0 LL, 0 TL/LT)'
    );
    expect(
      render.perspectiveMatchCounts({ww: 8, wt: 2, split: 5, tl: 1, ll: 4}, false)
    ).toEqual({ww: 4, wt: 1, split: 5, tl: 2, ll: 8});

    const tipDb = new Database(':memory:', {now: NOW});
    tipDb.syncLadders(undefined, NOW);
    syncTestProjects(tipDb, path.join(tmpDir, 'avatars'), NOW);
    forceLadderActive(tipDb, 'gen1ou20261109');
    const vFp1 = createVersionAndPassSmoke(tipDb, 'foul-play', '1.0.0', ['gen1ou20261109'], DAY_1);
    const vMeta = createVersionAndPassSmoke(tipDb, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    tipDb.setLadderAnchor('gen1ou20261109', 'metamon', '1.0.0', DAY_1 + 20);

    let ts = DAY_1 + 100;
    // vFp1 vs vMeta: 2 WW, 1 WT, 1 TW, 1 WL, 1 LW, 1 TT, 1 TL, 1 LT, 3 LL (4W-3T-5L, 12 matches)
    const fp1Outcomes: Array<[ratings.GameOutcome, ratings.GameOutcome]> = [
      ['W', 'W'], ['W', 'W'],
      ['W', 'T'], ['T', 'W'],
      ['W', 'L'], ['L', 'W'], ['T', 'T'],
      ['T', 'L'], ['L', 'T'],
      ['L', 'L'], ['L', 'L'], ['L', 'L'],
    ];
    for (const [g1, g2] of fp1Outcomes) {
      playMatch(tipDb, 'gen1ou20261109', vFp1, vMeta, g1, g2, ts++);
    }
    tipDb.db.prepare(
      'UPDATE ladder_entries SET ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
    ).run(ts, 'gen1ou20261109', vFp1);
    const vFp2 = createVersionAndPassSmoke(
      tipDb, 'foul-play', '2.0.0', ['gen1ou20261109'], DAY_1 + 15 * 86400
    );
    ts = DAY_1 + 15 * 86400 + 100;
    // vFp2 vs vMeta: 3 WW, 1 WT, 1 WL, 1 LL (4W-1T-1L, 6 matches)
    const fp2Outcomes: Array<[ratings.GameOutcome, ratings.GameOutcome]> = [
      ['W', 'W'], ['W', 'W'], ['W', 'W'],
      ['W', 'T'],
      ['W', 'L'],
      ['L', 'L'],
    ];
    for (const [g1, g2] of fp2Outcomes) {
      playMatch(tipDb, 'gen1ou20261109', vFp2, vMeta, g1, g2, ts++);
    }
    tipDb.db.prepare(
      'UPDATE ladder_entries SET ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
    ).run(ts, 'gen1ou20261109', vFp2);
    tipDb.recomputeLadderRatings('gen1ou20261109', ts);

    const h = await startRenderHarness({db: tipDb, publicDir: tmpPublic, now: ts + 60});
    try {
      const fp1Tip = '12 matches (W: 2 WW, 2 WT/TW · T: 3 WL/LW/TT · L: 3 LL, 2 TL/LT)';
      const fp2Tip = '6 matches (W: 3 WW, 1 WT/TW · T: 1 WL/LW/TT · L: 1 LL, 0 TL/LT)';
      const fpAllTip = '18 matches (W: 5 WW, 3 WT/TW · T: 4 WL/LW/TT · L: 4 LL, 2 TL/LT)';
      const metaTip = '18 matches (W: 4 WW, 2 WT/TW · T: 4 WL/LW/TT · L: 5 LL, 3 TL/LT)';
      const metaVsFp2Tip = '6 matches (W: 1 WW, 0 WT/TW · T: 1 WL/LW/TT · L: 3 LL, 1 TL/LT)';

      const ladderHtml = await h.getText('/arena/ladders/rby/');
      expect(ladderHtml).toContain(`title="${fp1Tip}">4–3–5</td>`);
      expect(ladderHtml).toContain(`title="${fp2Tip}">4–1–1</td>`);
      expect(ladderHtml).toContain(`title="${metaTip}">6–4–8</td>`);
      // Matchups heatmap includes total matches + breakdown (without duplicating total) + LOS.
      expect(ladderHtml).toContain(`title="${fp2Tip} · LOS `);
      expect(ladderHtml).toContain(`title="${metaVsFp2Tip} · LOS `);

      const fpHtml = await h.getText('/projects/foul-play/');
      // Summary card defaults to all versions summed across v1.0.0 + v2.0.0.
      expect(fpHtml).toContain(
        `<td id="stat-record"><span title="${fpAllTip}">8–4–6</span></td>`
      );
      // Versions table rows carry each version's own breakdown.
      expect(fpHtml).toContain(`title="${fp1Tip}">4–3–5</td>`);
      expect(fpHtml).toContain(`title="${fp2Tip}">4–1–1</td>`);
      // Head-to-Head row for champion v2.0.0 vs metamon carries the pairwise breakdown.
      expect(fpHtml).toContain(`data-val="4" title="${fp2Tip}">4–1–1</td>`);
      // Shared isomorphic invertCategory flips WT->LT and TW->TL for both SSR and client.
      expect(fmt.invertCategory('WT')).toBe('LT');
      expect(fmt.invertCategory('TW')).toBe('TL');
      expect(fmt.invertCategory('WW')).toBe('LL');
      expect(fmt.invertCategory('WL')).toBe('LW');
      expect(fmt.invertCategory('TT')).toBe('TT');

      // High-versionId perspective (metamon > foul-play) inverts WW<->LL and WT<->TL on H2H.
      const metaHtml = await h.getText('/projects/metamon/');
      expect(metaHtml).toContain(`data-val="1" title="${metaVsFp2Tip}">1–1–4</td>`);
    } finally {
      await h.close();
      tipDb.close();
    }
  });

  test('skips loadAllPairs in computeAdjacentLosMap when target agent has direct lowLos', () => {
    const losDb = new Database(':memory:', {now: NOW});
    try {
      losDb.syncLadders(undefined, NOW);
      syncTestProjects(losDb, path.join(tmpDir, 'avatars'), NOW);
      forceLadderActive(losDb, 'gen1ou20261109');
      const vFp = createVersionAndPassSmoke(losDb, 'foul-play', '1.0.0', ['gen1ou20261109'], DAY_1);
      const vMeta = createVersionAndPassSmoke(losDb, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
      const vJax = createVersionAndPassSmoke(
        losDb, 'jaxcalibur', '1.0.0', ['gen1ou20261109'], DAY_1
      );
      const vAth = createVersionAndPassSmoke(losDb, 'athena', '1.0.0', ['gen1ou20261109'], DAY_1);
      losDb.setLadderAnchor('gen1ou20261109', 'athena', '1.0.0', DAY_1 + 10);

      let ts = DAY_1 + 100;
      for (let i = 0; i < 45; i++) {
        playMatch(
          losDb, 'gen1ou20261109', vFp, vMeta, i < 8 ? 'L' : 'W', i < 20 ? 'L' : 'W', ts++
        );
        playMatch(losDb, 'gen1ou20261109', vFp, vJax, i < 6 ? 'L' : 'W', i < 15 ? 'L' : 'W', ts++);
        playMatch(
          losDb, 'gen1ou20261109', vMeta, vJax, i < 9 ? 'L' : 'W', i < 21 ? 'L' : 'W', ts++
        );
        playMatch(
          losDb, 'gen1ou20261109', vMeta, vAth, i < 6 ? 'L' : 'W', i < 15 ? 'L' : 'W', ts++
        );
        playMatch(losDb, 'gen1ou20261109', vJax, vAth, i < 9 ? 'L' : 'W', i < 18 ? 'L' : 'W', ts++);
      }

      const allEntries = losDb.getLeaderboardEntries('gen1ou20261109');
      const fpAgent = losDb.getAgentBySlug('foul-play')!;
      const fpPairs = losDb.getPairAggregatesForAgentOnLadder('gen1ou20261109', fpAgent.id);
      const fullLos = render.computeAdjacentLosMap(
        allEntries,
        losDb.getPairAggregatesForLadder('gen1ou20261109'),
        'active'
      ).get(vFp)!;

      let loadCalls = 0;
      const result = render.computeAdjacentLosMap(allEntries, fpPairs, 'active', {
        targetVersionIds: new Set([vFp]),
        loadAllPairs: () => {
          loadCalls++;
          return losDb.getPairAggregatesForLadder('gen1ou20261109');
        },
      });
      expect(loadCalls).toBe(0);
      expect(result.get(vFp)).toBeCloseTo(fullLos, 6);
    } finally {
      losDb.close();
    }
  });

  test('orders /arena/ladders/:key.json snapshots chronologically across versions', async () => {
    const snapDb = new Database(':memory:', {now: NOW});
    snapDb.syncLadders(undefined, NOW);
    syncTestProjects(snapDb, path.join(tmpDir, 'avatars'), NOW);
    forceLadderActive(snapDb, 'gen1ou20261109');
    const vFp = createVersionAndPassSmoke(snapDb, 'foul-play', '1.0.0', ['gen1ou20261109'], DAY_1);
    const vMeta = createVersionAndPassSmoke(snapDb, 'metamon', '1.0.0', ['gen1ou20261109'], DAY_1);
    const ins = snapDb.db.prepare(`
      INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
      VALUES ('gen1ou20261109', ?, ?, 20, 1500, 30, 50)
    `);
    const t10 = Math.floor(Date.UTC(2026, 10, 10, 0) / 1000);
    const t11 = Math.floor(Date.UTC(2026, 10, 11, 4) / 1000);
    const t12 = Math.floor(Date.UTC(2026, 10, 12, 8) / 1000);
    ins.run(vFp, t10);
    ins.run(vFp, t12);
    ins.run(vMeta, t10);
    ins.run(vMeta, t11);

    const h = await startRenderHarness({db: snapDb, publicDir: tmpPublic, now: NOW});
    try {
      const doc = JSON.parse(await h.getText('/arena/ladders/rby.json')) as {
        snapshots: Array<{bucketAt: number; slug: string}>;
      };
      expect(doc.snapshots.map(s => `${s.bucketAt}:${s.slug}`)).toEqual([
        `${t10}:foul-play`,
        `${t10}:metamon`,
        `${t11}:metamon`,
        `${t12}:foul-play`,
      ]);
    } finally {
      await h.close();
      snapDb.close();
    }
  });

  test('preserves 4-hourly snapshots within 14 days in downsampleHistorySeries', () => {
    const start = Math.floor(Date.UTC(2026, 10, 1, 0) / 1000);
    const pts = Array.from({length: 30}, (_, i) => ({
      bucketAt: start + i * 4 * 3600,
      versionId: 1,
      elo: 1500 + i,
    }));
    const out = render.downsampleHistorySeries(pts, pts[pts.length - 1].bucketAt - pts[0].bucketAt);
    expect(out).toHaveLength(30);
  });

  test('downsamples multi-month 4-hourly series while keeping version switches', () => {
    const start = Math.floor(Date.UTC(2026, 0, 1, 0) / 1000);
    const totalBuckets = 120 * 6; // 120 days of 4-hourly points
    const pts = Array.from({length: totalBuckets}, (_, i) => ({
      bucketAt: start + i * 4 * 3600,
      versionId: i >= 300 ? 2 : 1,
      elo: 1500 + (i % 50),
    }));
    const span = pts[pts.length - 1].bucketAt - pts[0].bucketAt;
    const out = render.downsampleHistorySeries(pts, span);
    expect(out.length).toBeLessThan(120);
    expect(out[0]).toEqual(pts[0]);
    expect(out[out.length - 1]).toEqual(pts[pts.length - 1]);
    expect(out.some((pt, idx) => idx > 0 && pt.versionId !== out[idx - 1].versionId)).toBe(true);
  });

  test('renders intraday HH:00 ticks on sub-48h ladder history charts', async () => {
    const dayStart = Math.floor(Date.UTC(2026, 10, 28, 0) / 1000);
    const shortDb = new Database(':memory:', {now: dayStart + 16 * 3600});
    shortDb.syncLadders(undefined, dayStart);
    syncTestProjects(shortDb, path.join(tmpDir, 'avatars'), dayStart);
    forceLadderActive(shortDb, 'gen1ou20261109');
    const vFp = createVersionAndPassSmoke(
      shortDb, 'foul-play', '1.0.0', ['gen1ou20261109'], dayStart
    );
    const vMeta = createVersionAndPassSmoke(
      shortDb, 'metamon', '1.0.0', ['gen1ou20261109'], dayStart
    );
    playMatch(shortDb, 'gen1ou20261109', vFp, vMeta, 'W', 'W', dayStart + 3600);
    playMatch(shortDb, 'gen1ou20261109', vFp, vMeta, 'W', 'L', dayStart + 5 * 3600);
    playMatch(shortDb, 'gen1ou20261109', vFp, vMeta, 'L', 'L', dayStart + 9 * 3600);
    playMatch(shortDb, 'gen1ou20261109', vFp, vMeta, 'W', 'W', dayStart + 13 * 3600);
    shortDb.db.prepare('UPDATE rating_snapshots SET se = 55 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );
    shortDb.db.prepare('UPDATE ladder_entries SET se = 55 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );

    const h = await startRenderHarness({
      db: shortDb,
      publicDir: tmpPublic,
      now: dayStart + 16 * 3600,
    });
    try {
      const html = await h.getText('/arena/ladders/rby/');
      expect(html).toContain('Nov 28 00:00');
      expect(html).toContain('>Now</text>');
    } finally {
      await h.close();
      shortDb.close();
    }
  });

  test('downsamples multi-month series while preserving provisional-to-ranked transitions', () => {
    const start = Math.floor(Date.UTC(2026, 0, 1, 0) / 1000);
    const totalBuckets = 60 * 6; // 60 days of 4-hourly points
    const pts = Array.from({length: totalBuckets}, (_, i) => ({
      bucketAt: start + i * 4 * 3600,
      versionId: 1,
      provisional: i < 15,
      elo: 1500 + (i % 40),
    }));
    const span = pts[pts.length - 1].bucketAt - pts[0].bucketAt;
    const out = render.downsampleHistorySeries(pts, span);
    const transitionIdx = out.findIndex(
      (pt, idx) => idx > 0 && pt.provisional !== out[idx - 1].provisional
    );
    expect(transitionIdx).toBeGreaterThan(0);
    expect(out[transitionIdx].bucketAt).toBe(pts[15].bucketAt);
  });

  test('renders provisional history dotted with solid ranked and dashed retired runs', async () => {
    const dayStart = Math.floor(Date.UTC(2026, 10, 28, 0) / 1000);
    const oldSubAt = dayStart - 15 * 86400;
    const nowSec = dayStart + 16 * 3600;
    const histDb = new Database(':memory:', {now: nowSec});
    histDb.syncLadders(undefined, oldSubAt);
    syncTestProjects(histDb, path.join(tmpDir, 'avatars'), oldSubAt);
    forceLadderActive(histDb, 'gen1ou20261109');

    const vFpOld = createVersionAndPassSmoke(
      histDb, 'foul-play', '1.0.0', ['gen1ou20261109'], oldSubAt
    );
    const vMeta = createVersionAndPassSmoke(
      histDb, 'metamon', '1.0.0', ['gen1ou20261109'], oldSubAt
    );
    playMatch(histDb, 'gen1ou20261109', vFpOld, vMeta, 'W', 'L', oldSubAt + 100);

    // Retire foul-play 1.0.0 and submit 1.1.0 after cooldown to test retired dashes + Best mode.
    histDb.db.prepare(
      "UPDATE ladder_entries SET role = 'retired', retired_at = ?, " +
      'matches = 30, elo = 1600, se = 28 WHERE ladder_id = ? AND version_id = ?'
    ).run(dayStart + 12 * 3600, 'gen1ou20261109', vFpOld);
    const vFpNew = createVersionAndPassSmoke(
      histDb, 'foul-play', '1.1.0', ['gen1ou20261109'], dayStart + 4 * 3600
    );
    playMatch(histDb, 'gen1ou20261109', vFpNew, vMeta, 'W', 'W', dayStart + 4 * 3600 + 100);
    histDb.db.prepare(
      'UPDATE ladder_entries SET matches = 55, elo = 1670, se = 27 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', vFpNew);
    histDb.db.prepare(
      'UPDATE ladder_entries SET matches = 60, elo = 1500, se = 26 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', vMeta);

    const b0 = dayStart;
    const b1 = dayStart + 4 * 3600;
    const b2 = dayStart + 8 * 3600;
    const b3 = dayStart + 12 * 3600;
    const b4 = dayStart + 16 * 3600;
    histDb.db.prepare('DELETE FROM rating_snapshots WHERE ladder_id = ?').run('gen1ou20261109');
    const ins = histDb.db.prepare(`
      INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
      VALUES ('gen1ou20261109', ?, ?, ?, ?, ?, 0.5)
    `);
    // foul-play 1.1.0: provisional at b1 (spike 1900) and b2, then ranked at b3 and b4.
    ins.run(vFpNew, b1, 4, 1900, 120);
    ins.run(vFpNew, b2, 12, 1640, 58);
    ins.run(vFpNew, b3, 50, 1655, 29);
    ins.run(vFpNew, b4, 55, 1670, 27);
    // foul-play 1.0.0 (retired): provisional at b0, ranked at b1..b3.
    ins.run(vFpOld, b0, 14, 1560, 55);
    ins.run(vFpOld, b1, 50, 1590, 29);
    ins.run(vFpOld, b2, 54, 1605, 28);
    ins.run(vFpOld, b3, 58, 1600, 28);
    // metamon 1.0.0: ranked throughout.
    ins.run(vMeta, b0, 52, 1500, 29);
    ins.run(vMeta, b4, 60, 1500, 26);

    const h = await startRenderHarness({
      db: histDb,
      publicDir: tmpPublic,
      now: nowSec,
    });
    try {
      const html = await h.getText('/arena/ladders/rby/');
      const historySection = /<section id="history">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
      const activePane =
        /data-mode="active"[^>]*>([\s\S]*?)<\/figure>/.exec(historySection)?.[1] ?? '';
      const bestPane =
        /data-mode="best"[^>]*>([\s\S]*?)<\/figure>/.exec(historySection)?.[1] ?? '';
      const allPane =
        /data-mode="all"[^>]*>([\s\S]*?)<\/figure>/.exec(historySection)?.[1] ?? '';

      // Active: foul-play 1.1.0 (#1, stroke var(--hl-symbol)) clips early high-SE b1 (SE 120,
      // 1900 spike) and retains plottable provisional b2 (SE 58) as a dotted polyline (`0.1,4.5`
      // + round caps) meeting its solid ranked polyline.
      const activeFpPolys = Array.from(
        activePane.matchAll(/<polyline[^>]*stroke="var\(--hl-symbol\)"[^>]*>/g),
        m => m[0]
      );
      expect(activeFpPolys).toHaveLength(2);
      const dottedFp = activeFpPolys.find(p => p.includes('stroke-dasharray="0.1,4.5"'));
      const solidFp = activeFpPolys.find(p => !p.includes('stroke-dasharray='));
      expect(dottedFp).toBeDefined();
      expect(dottedFp).toContain('stroke-linecap="round"');
      expect(dottedFp).toContain('stroke-opacity="0.8"');
      expect(solidFp).toBeDefined();
      const dottedPts = /points="([^"]+)"/.exec(dottedFp!)![1].split(' ');
      const solidPts = /points="([^"]+)"/.exec(solidFp!)![1].split(' ');
      expect(dottedPts).toHaveLength(2); // b2 (SE 58) -> b3 (ranked); b1 (SE 120) clipped
      expect(solidPts).toHaveLength(2); // b3 -> b4
      expect(dottedPts[dottedPts.length - 1]).toBe(solidPts[0]);
      expect(activePane).not.toContain('>1950</text>');

      // All: retired foul-play 1.0.0 renders provisional b0->b1 dotted (b0 SE 55 <= 60) and ranked
      // b1->b3 dashed (`5,3`), both at retired opacity `0.65`.
      const allRetiredPolys = Array.from(
        allPane.matchAll(/<polyline[^>]*stroke-opacity="0\.65"[^>]*>/g),
        m => m[0]
      );
      expect(allRetiredPolys).toHaveLength(2);
      expect(
        allRetiredPolys.some(
          p => p.includes('stroke-dasharray="0.1,4.5"') && p.includes('stroke-linecap="round"')
        )
      ).toBe(true);
      expect(allRetiredPolys.some(p => p.includes('stroke-dasharray="5,3"'))).toBe(true);

      // Best: at b1/b2 foul-play 1.0.0 (ranked) takes precedence over foul-play 1.1.0
      // (provisional), so the stitched curve stays ranked from b1 onward without switching.
      const bestFpPolys = Array.from(
        bestPane.matchAll(/<polyline[^>]*stroke="var\(--hl-symbol\)"[^>]*>/g),
        m => m[0]
      );
      expect(bestFpPolys).toHaveLength(2);
      const bestDottedPts = /points="([^"]+)"/.exec(
        bestFpPolys.find(p => p.includes('stroke-dasharray="0.1,4.5"'))!
      )![1].split(' ');
      const bestSolidPts = /points="([^"]+)"/.exec(
        bestFpPolys.find(p => !p.includes('stroke-dasharray='))!
      )![1].split(' ');
      expect(bestDottedPts).toHaveLength(2); // only b0 -> b1 (before 1.0.0 graduated)
      expect(bestSolidPts).toHaveLength(4); // b1 -> b2 -> b3 -> b4 (all ranked, no 1900 spike)
      expect(bestPane).toContain('<title>1.1.0</title>');

      // Confidence band fades plottable provisional segments linearly from `0` to full `0.1` at
      // the ranked transition, using distinct gradient IDs per mode pane.
      expect(activePane).toContain('<linearGradient id="history-ci-gen1ou20261109-active"');
      expect(activePane).toContain('fill="url(#history-ci-gen1ou20261109-active)"');
      const activeStops = Array.from(
        activePane.matchAll(/<stop offset="([^"]+)" stop-color="([^"]+)" stop-opacity="([^"]+)"/g),
        m => ({offset: m[1], color: m[2], opacity: Number(m[3])})
      );
      expect(activeStops).toHaveLength(3);
      expect(activeStops[0].opacity).toBe(0);
      expect(activeStops[1].opacity).toBe(0.1);
      expect(activeStops[2].opacity).toBe(0.1);
      expect(bestPane).toContain('id="history-ci-gen1ou20261109-best"');
      expect(allPane).toContain('id="history-ci-gen1ou20261109-all"');

      // Profile version lineage SVG uses the same linear provisional fade per version.
      const profileHtml = await h.getText('/projects/foul-play/');
      expect(profileHtml).toContain(`id="lineage-ci-rby-${vFpNew}"`);
      expect(profileHtml).toContain(`fill="url(#lineage-ci-rby-${vFpNew})"`);
      expect(profileHtml).not.toContain('>1900</text>');
      expect(activePane).toContain('>1700</text>');
      expect(activePane).toContain('>1600</text>');
      expect(activePane).toContain('>1500</text>');
      expect(activePane).not.toContain('>1800</text>');
      expect(activePane).not.toContain('>1350</text>');
    } finally {
      await h.close();
      histDb.close();
    }
  });

  test('computeEloAxis uses dynamic 100-Elo ticks and 1500-anchored 200-Elo on wide spans', () => {
    expect(render.computeEloAxis([])).toEqual({min: 1400, max: 1600, step: 100});
    expect(render.computeEloAxis([1500])).toEqual({min: 1400, max: 1600, step: 100});
    expect(render.computeEloAxis([1500, 1774.7])).toEqual({min: 1400, max: 1800, step: 100});
    expect(render.computeEloAxis([1429.7, 1613.3])).toEqual({min: 1400, max: 1700, step: 100});
    expect(render.computeEloAxis([1516.1, 1692.1])).toEqual({min: 1500, max: 1800, step: 100});
    // Wide spans (> 600 Elo) step by 200 anchored on 1500 so 1500 always lands on a gridline.
    for (const [input, expected] of [
      [[1200, 1850], {min: 1100, max: 1900, step: 200}],
      [[1550, 2250], {min: 1500, max: 2300, step: 200}],
      [[800, 1200], {min: 700, max: 1500, step: 200}],
    ] as const) {
      const axis = render.computeEloAxis(input);
      expect(axis).toEqual(expected);
      expect((axis.max - 1500) % axis.step).toBe(0);
      expect((1500 - axis.min) % axis.step).toBe(0);
    }
  });

  test('computeEloAxis shifts bounds around a custom anchor Elo', () => {
    expect(historyChart.computeEloAxis([1842, 2137], 1842)).toEqual({
      min: 1800,
      max: 2200,
      step: 100,
    });
    expect(historyChart.computeEloAxis([1950, 2750], 2460)).toEqual({
      min: 1900,
      max: 2900,
      step: 200,
    });
  });

  test('computeScaledElo shifts played entrants while leaving unplayed unshifted', () => {
    expect(historyChart.computeScaledElo(1500, 1500)).toBe(1500);
    expect(historyChart.computeScaledElo(1500, 2000)).toBe(2000);
    expect(historyChart.computeScaledElo(1620, 2000)).toBe(2120);
    expect(historyChart.computeScaledElo(1500, 2000, false)).toBe(1500);
  });

  test('historyChart constants stay in parity with server/ratings', () => {
    expect(historyChart.GXE_PRIOR_RD).toBe(ratings.GXE_PRIOR_ELO_STD);
    expect(historyChart.GXE_C).toBe(ratings.GXE_C);
    expect(historyChart.RANKED_MAX_SE).toBe(ratings.RANKED_MAX_SE);
  });

  test('clampAnchorElo clamps bounds, rounds integers, or falls back to 1500', () => {
    expect(historyChart.clampAnchorElo(NaN)).toBe(1500);
    expect(historyChart.clampAnchorElo(Infinity)).toBe(1500);
    expect(historyChart.clampAnchorElo(500)).toBe(1000);
    expect(historyChart.clampAnchorElo(9999)).toBe(3500);
    expect(historyChart.clampAnchorElo(1612.6)).toBe(1613);
  });

  test('computeScaledGxe converts shifted ratings onto PS RD 130 scale', () => {
    const randRefs: historyChart.PsLadderReference[] = [
      {
        rank: 1, format: 'gen9randombattle', elo: 2427, rpr: 1964, gxe: 92.1,
        username: 'CinccinoNew',
      },
      {
        rank: 10, format: 'gen9randombattle', elo: 2373, rpr: 1926, gxe: 90.6,
        username: 'RandbatsAce',
      },
      {
        rank: 100, format: 'gen9randombattle', elo: 2216, rpr: 1850, gxe: 86.5,
        username: 'ChoiceScarf',
      },
    ];
    expect(historyChart.computeScaledGxe(1500, 30, 1000, randRefs)).toBeCloseTo(50, 5);
    expect(Number(historyChart.computeScaledGxe(1500, 29, 2427, randRefs).toFixed(1))).toBe(92.1);
    expect(Number(historyChart.computeScaledGxe(1500, 26, 2373, randRefs).toFixed(1))).toBe(90.6);
    expect(Number(historyChart.computeScaledGxe(1500, 25, 2216, randRefs).toFixed(1))).toBe(86.5);
    expect(historyChart.computeScaledGxe(1500, 30, 2427, randRefs, false)).toBe(50);
  });

  test('computePsAnchorRpr interpolates checkpoints below 1500 for low-Elo formats', () => {
    const rbyRefs: historyChart.PsLadderReference[] = [
      {rank: 1, format: 'gen1ou', elo: 1612, rpr: 1786, gxe: 81.9, username: 'SpaceHunterX'},
      {rank: 10, format: 'gen1ou', elo: 1534, rpr: 1758, gxe: 79.7, username: 'RBYVet'},
      {rank: 100, format: 'gen1ou', elo: 1488, rpr: 1712, gxe: 75.5, username: 'TaurosLead'},
    ];
    expect(historyChart.computePsAnchorRpr(1000, rbyRefs)).toBe(1500);
    expect(historyChart.computePsAnchorRpr(1488, rbyRefs)).toBeCloseTo(1712, 6);
    expect(historyChart.computePsAnchorRpr(1534, rbyRefs)).toBeCloseTo(1758, 6);
    expect(historyChart.computePsAnchorRpr(1612, rbyRefs)).toBeCloseTo(1786, 6);
    expect(historyChart.computeScaledGxe(1500, 38, 1488, rbyRefs)).toBeCloseTo(75.5, 0);
  });

  test('computePsAnchorRpr pools non-monotonic rank rpr values monotonically via PAVA', () => {
    const svRefs: historyChart.PsLadderReference[] = [
      {rank: 1, format: 'gen9ou', elo: 1906, rpr: 1883, gxe: 88.3, username: 'Leader'},
      {rank: 10, format: 'gen9ou', elo: 1792, rpr: 1748, gxe: 78.8, username: 'TopTen'},
      {rank: 100, format: 'gen9ou', elo: 1700, rpr: 1782, gxe: 81.6, username: 'TopHundred'},
    ];
    expect(historyChart.computePsAnchorRpr(1700, svRefs)).toBeCloseTo(1765, 6);
    expect(historyChart.computePsAnchorRpr(1792, svRefs)).toBeCloseTo(1765, 6);
    expect(historyChart.computePsAnchorRpr(1906, svRefs)).toBeCloseTo(1883, 6);
  });

  test('computePsAnchorRpr averages duplicate-Elo checkpoints without dividing by zero', () => {
    const decayedRefs: historyChart.PsLadderReference[] = [
      {rank: 1, format: 'gen9old', elo: 1500, rpr: 1660, gxe: 70.0, username: 'One'},
      {rank: 10, format: 'gen9old', elo: 1500, rpr: 1630, gxe: 67.0, username: 'Ten'},
      {rank: 100, format: 'gen9old', elo: 1500, rpr: 1600, gxe: 64.0, username: 'Hundred'},
    ];
    expect(historyChart.computePsAnchorRpr(1500, decayedRefs)).toBeCloseTo(1630, 6);
    expect(historyChart.computePsAnchorRpr(1250, decayedRefs)).toBeCloseTo(1565, 6);
  });

  test('computePsAnchorRpr caps extrapolation slope at 1 above top checkpoint', () => {
    const steepRef: historyChart.PsLadderReference[] = [
      {rank: 1, format: 'gen1micro', elo: 1100, rpr: 1800, gxe: 83.0, username: 'Steep'},
    ];
    const randRef: historyChart.PsLadderReference[] = [
      {
        rank: 1, format: 'gen9randombattle', elo: 2427, rpr: 1964, gxe: 92.1,
        username: 'CinccinoNew',
      },
    ];
    expect(historyChart.computePsAnchorRpr(1200, steepRef)).toBeCloseTo(1900, 6);
    expect(historyChart.computePsAnchorRpr(2627, randRef)).toBeCloseTo(
      1964 + 200 * ((1964 - 1500) / (2427 - 1000)),
      6
    );
  });

  test('computePsAnchorRpr falls back to 1:1 mapping when no valid checkpoint exists', () => {
    const lowRprRef: historyChart.PsLadderReference[] = [
      {rank: 1, format: 'gen9newformat', elo: 1620, rpr: 1450, gxe: 45.0, username: 'EarlyLeader'},
    ];
    expect(historyChart.computePsAnchorRpr(1700, lowRprRef)).toBe(1700);
    expect(historyChart.computePsAnchorRpr(1700, [])).toBe(1700);
    expect(historyChart.computeScaledGxe(1500, 30, 1700, lowRprRef)).toBeGreaterThan(50);
  });

  test('historyChart.renderNode draws an off-tick dashed gridline for non-100 anchors', () => {
    const spec: historyChart.Spec = {
      ladderId: 'gen1ou20261109',
      mode: 'active',
      ariaLabel: 'RBY History',
      minBucket: 1_760_000_000,
      maxBucket: 1_760_086_400,
      nowBucket: 1_760_086_400,
      allBuckets: [1_760_000_000, 1_760_086_400],
      showTime: false,
      isArchived: false,
      stitchByAgent: false,
      series: [{
        displayName: 'Alpha',
        versionSuffix: '',
        color: '#2563eb',
        bold: true,
        retired: false,
        points: [
          {bucketAt: 1_760_000_000, elo: 1500, se: 25, provisional: false},
          {bucketAt: 1_760_086_400, elo: 1620, se: 20, provisional: false},
        ],
      }],
    };
    const svg = String(historyChart.renderNode(spec, 1612));
    expect(svg).toContain('stroke-dasharray="3,3"');
    expect(svg).toContain('Alpha (1732)');
  });

  const setupAnchorLadderHarness = async () => {
    const dayStart = Math.floor(Date.UTC(2026, 10, 28, 0) / 1000);
    const scaleDb = new Database(':memory:', {now: dayStart + 8 * 3600});
    scaleDb.syncLadders(undefined, dayStart);
    syncTestProjects(scaleDb, path.join(tmpDir, 'avatars'), dayStart);
    forceLadderActive(scaleDb, 'gen1ou20261109');
    const vFp = createVersionAndPassSmoke(
      scaleDb, 'foul-play', '1.0.0', ['gen1ou20261109'], dayStart
    );
    const vMeta = createVersionAndPassSmoke(
      scaleDb, 'metamon', '1.0.0', ['gen1ou20261109'], dayStart
    );
    playMatch(scaleDb, 'gen1ou20261109', vFp, vMeta, 'W', 'W', dayStart + 3600);
    scaleDb.db.prepare(
      'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', vMeta);
    const h = await startRenderHarness({
      db: scaleDb,
      publicDir: tmpPublic,
      now: dayStart + 8 * 3600,
    });
    return {dayStart, scaleDb, h};
  };

  test('renders inline anchor Elo input with Arena 1500 preset before PS sync', async () => {
    const {scaleDb, h} = await setupAnchorLadderHarness();
    try {
      const html = await h.getText('/arena/ladders/rby/');
      expect(html).toContain('id="anchor-elo"');
      expect(html).toContain('id="anchor-elo-menu"');
      expect(html).toContain('data-anchor-preset="1500"');
      expect(html).not.toContain('PS #1');
      expect(html).toContain('id="ladder-history-data"');
    } finally {
      await h.close();
      scaleDb.close();
    }
  });

  test('renders cached PS #1, #10, #100 preset tooltips once ps_ladders is populated', async () => {
    const {dayStart, scaleDb, h} = await setupAnchorLadderHarness();
    try {
      scaleDb.replacePsLadders('gen1ou20261109', [
        {
          rank: 1, format: 'gen1ou', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9,
          username: 'SpaceHunterX', fetchedAt: dayStart + 8 * 3600,
        },
        {
          rank: 10, format: 'gen1ou', elo: 1534, rpr: 1758, rprd: 34, gxe: 79.7,
          username: 'RBYVet', fetchedAt: dayStart + 8 * 3600,
        },
        {
          rank: 100, format: 'gen1ou', elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5,
          username: 'TaurosLead', fetchedAt: dayStart + 8 * 3600,
        },
      ]);
      const rbyHtml = await h.getText('/arena/ladders/rby/');
      expect(rbyHtml).toContain('data-anchor-preset="1612"');
      expect(rbyHtml).toContain('data-anchor-rank="1"');
      expect(rbyHtml).toContain('PS #1');
      expect(rbyHtml).toContain('SpaceHunterX');
      expect(rbyHtml).toContain('81.9% GXE');
      expect(rbyHtml).toContain('data-anchor-preset="1534"');
      expect(rbyHtml).toContain('data-anchor-rank="10"');
      expect(rbyHtml).toContain('PS #10');
      expect(rbyHtml).toContain('RBYVet');
      expect(rbyHtml).toContain('79.7% GXE');
      expect(rbyHtml).toContain('data-anchor-preset="1488"');
      expect(rbyHtml).toContain('data-anchor-rank="100"');
      expect(rbyHtml).toContain('PS #100');
      expect(rbyHtml).toContain('TaurosLead');
      expect(rbyHtml).toContain('75.5% GXE');
    } finally {
      await h.close();
      scaleDb.close();
    }
  });

  test('escapes HTML script sequences inside #ladder-history-data as valid JSON', async () => {
    const {dayStart, scaleDb, h} = await setupAnchorLadderHarness();
    try {
      scaleDb.upsertPsLadder({
        ladderId: 'gen1ou20261109',
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: '<!--</script>-->',
        fetchedAt: dayStart + 8 * 3600,
      });
      const escapedHtml = await h.getText('/arena/ladders/rby/');
      const payloadMatch =
        /<script id="ladder-history-data" type="application\/json">([\s\S]*?)<\/script>/
          .exec(escapedHtml);
      expect(payloadMatch).not.toBeNull();
      expect(payloadMatch![1]).not.toContain('<!--');
      expect(payloadMatch![1]).not.toContain('-->');
      expect(JSON.parse(payloadMatch![1]).psRefs[0].username).toBe('<!--</script>-->');
    } finally {
      await h.close();
      scaleDb.close();
    }
  });

  test('omits inline anchor Elo controls on upcoming ladders', async () => {
    const {scaleDb, h} = await setupAnchorLadderHarness();
    try {
      const upcomingHtml = await h.getText('/arena/ladders/adv/');
      expect(upcomingHtml).not.toContain('id="anchor-elo"');
      expect(upcomingHtml).not.toContain('id="anchor-elo-menu"');
    } finally {
      await h.close();
      scaleDb.close();
    }
  });

  test('omits inline anchor Elo input when anchor entry has zero completed matches', async () => {
    const dayStart = Math.floor(Date.UTC(2026, 10, 28, 0) / 1000);
    const zeroDb = new Database(':memory:', {now: dayStart + 8 * 3600});
    zeroDb.syncLadders(undefined, dayStart);
    syncTestProjects(zeroDb, path.join(tmpDir, 'avatars'), dayStart);
    forceLadderActive(zeroDb, 'gen1ou20261109');
    const vMeta = createVersionAndPassSmoke(
      zeroDb, 'metamon', '1.0.0', ['gen1ou20261109'], dayStart
    );
    zeroDb.db.prepare(
      'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
    ).run('gen1ou20261109', vMeta);
    const h = await startRenderHarness({
      db: zeroDb,
      publicDir: tmpPublic,
      now: dayStart + 8 * 3600,
    });
    try {
      const html = await h.getText('/arena/ladders/rby/');
      expect(html).not.toContain('id="anchor-elo"');
      expect(html).not.toContain('id="anchor-elo-menu"');
      expect(html).not.toContain('id="ladder-history-data"');
    } finally {
      await h.close();
      zeroDb.close();
    }
  });

  test('omits profile lineage chart while every version exceeds HISTORY_PLOT_MAX_SE', async () => {
    const dayStart = Math.floor(Date.UTC(2026, 10, 28, 0) / 1000);
    const earlyDb = new Database(':memory:', {now: dayStart + 8 * 3600});
    earlyDb.syncLadders(undefined, dayStart);
    syncTestProjects(earlyDb, path.join(tmpDir, 'avatars'), dayStart);
    forceLadderActive(earlyDb, 'gen1ou20261109');
    const vFp = createVersionAndPassSmoke(
      earlyDb, 'foul-play', '1.0.0', ['gen1ou20261109'], dayStart
    );
    const vMeta = createVersionAndPassSmoke(
      earlyDb, 'metamon', '1.0.0', ['gen1ou20261109'], dayStart
    );
    playMatch(earlyDb, 'gen1ou20261109', vFp, vMeta, 'W', 'W', dayStart + 3600);
    earlyDb.db.prepare('UPDATE rating_snapshots SET se = 75 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );
    earlyDb.db.prepare('UPDATE ladder_entries SET se = 75 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );
    const h = await startRenderHarness({
      db: earlyDb,
      publicDir: tmpPublic,
      now: dayStart + 8 * 3600,
    });
    try {
      const profileHtml = await h.getText('/projects/foul-play/');
      expect(profileHtml).not.toContain('Version Lineage and Rating Convergence');
      expect(profileHtml).not.toContain('<figure class="chart">');
      const ladderHtml = await h.getText('/arena/ladders/rby/');
      expect(ladderHtml).toContain('<section id="history" class="hide">');
    } finally {
      await h.close();
      earlyDb.close();
    }
  });

  test('renderConfidenceBand emits a flat polygon when every point is ranked', () => {
    const mapY = (elo: number) => 200 - elo * 0.1;
    const solid = render.renderConfidenceBand({
      id: 'ci-solid',
      points: [
        {x: 10, elo: 1600, se: 28, provisional: false},
        {x: 110, elo: 1620, se: 24, provisional: false},
      ],
      mapY,
      color: 'var(--hl-symbol)',
      opacity: 0.1,
    });
    expect(solid.def).toBeUndefined();
    expect(String(solid.polygon)).toContain('fill="var(--hl-symbol)" fill-opacity="0.1"');
  });

  test('renderConfidenceBand fades provisional CI linearly from 0 into ranked segments', () => {
    const mapY = (elo: number) => 200 - elo * 0.1;
    // Provisional prefix ramps linearly from `0` to `opacity` at the first ranked point (even
    // when first plotted SE is already well below 60, as when crossing mid-bucket); latched ranked
    // points stay full opacity even if `se` slightly exceeds 30 later.
    const faded = render.renderConfidenceBand({
      id: 'ci-faded',
      points: [
        {x: 100, elo: 1640, se: 41.4, provisional: true},
        {x: 150, elo: 1650, se: 33.6, provisional: true},
        {x: 200, elo: 1645, se: 32, provisional: false},
        {x: 300, elo: 1640, se: 25, provisional: false},
      ],
      mapY,
      color: 'var(--hl-symbol)',
      opacity: 0.1,
    });
    expect(faded.def).toBeDefined();
    expect(String(faded.polygon)).toContain('fill="url(#ci-faded)"');
    const stops = Array.from(
      String(faded.def).matchAll(/offset="([^"]+)" stop-color="([^"]+)" stop-opacity="([^"]+)"/g),
      m => ({offset: m[1], color: m[2], opacity: Number(m[3])})
    );
    expect(stops).toEqual([
      {offset: '0%', color: 'var(--hl-symbol)', opacity: 0},
      {offset: '50%', color: 'var(--hl-symbol)', opacity: 0.1},
      {offset: '100%', color: 'var(--hl-symbol)', opacity: 0.1},
    ]);
  });

  test('renderConfidenceBand ramps converging all-provisional series from 0 to endpoint SE', () => {
    const mapY = (elo: number) => 200 - elo * 0.1;
    const stillProv = render.renderConfidenceBand({
      id: 'ci-prov-progress',
      points: [
        {x: 100, elo: 1550, se: 58, provisional: true},
        {x: 150, elo: 1560, se: 48, provisional: true},
        {x: 200, elo: 1570, se: 40, provisional: true},
      ],
      mapY,
      color: 'var(--hl-symbol)',
      opacity: 0.1,
    });
    expect(stillProv.def).toBeDefined();
    const stops = Array.from(
      String(stillProv.def).matchAll(
        /offset="([^"]+)" stop-color="([^"]+)" stop-opacity="([^"]+)"/g
      ),
      m => ({offset: m[1], color: m[2], opacity: Number(m[3])})
    );
    expect(stops).toEqual([
      {offset: '0%', color: 'var(--hl-symbol)', opacity: 0},
      {offset: '100%', color: 'var(--hl-symbol)', opacity: 0.0563},
    ]);
  });

  test('renderConfidenceBand softens trailing provisional points after a ranked segment', () => {
    const mapY = (elo: number) => 200 - elo * 0.1;
    const stitched = render.renderConfidenceBand({
      id: 'ci-stitched',
      points: [
        {x: 100, elo: 1600, se: 26, provisional: false},
        {x: 200, elo: 1610, se: 24, provisional: false},
        {x: 300, elo: 1620, se: 45, provisional: true},
      ],
      mapY,
      color: 'var(--hl-symbol)',
      opacity: 0.1,
    });
    expect(stitched.def).toBeDefined();
    const stops = Array.from(
      String(stitched.def).matchAll(
        /offset="([^"]+)" stop-color="([^"]+)" stop-opacity="([^"]+)"/g
      ),
      m => ({offset: m[1], color: m[2], opacity: Number(m[3])})
    );
    expect(stops).toEqual([
      {offset: '0%', color: 'var(--hl-symbol)', opacity: 0.1},
      {offset: '50%', color: 'var(--hl-symbol)', opacity: 0.1},
      {offset: '100%', color: 'var(--hl-symbol)', opacity: 0.0444},
    ]);
  });

  test('renderConfidenceBand emits a flat faded polygon for uniform provisional SE', () => {
    const mapY = (elo: number) => 200 - elo * 0.1;
    const uniformProv = render.renderConfidenceBand({
      id: 'ci-uniform',
      points: [
        {x: 10, elo: 1500, se: 60, provisional: true},
        {x: 110, elo: 1500, se: 60, provisional: true},
      ],
      mapY,
      color: 'currentColor',
      opacity: 0.06,
    });
    expect(uniformProv.def).toBeUndefined();
    expect(String(uniformProv.polygon)).toContain('fill="currentColor" fill-opacity="0.015"');
  });

  test('renders agent /info telemetry panels across both, one-sided, silent games', () => {
    expect(
      render.renderAiPanelHtml('Hydra', 'Vertex', undefined, undefined, undefined)
    ).toBe('');

    const oneSided = render.renderAiPanelHtml(
      'Hydra',
      'Vertex',
      {win: 0.64, depth: 7, seldepth: 17, nodes: 205000, nps: 99000},
      undefined,
      [{turn: 1, p1: 0.52}, {turn: 2, p1: 0.64}],
      {activeTurn: 2, interactive: true}
    );
    expect(oneSided).toContain('64.0%');
    expect(oneSided).toContain('7/17');
    expect(oneSided).toContain('205.0k');
    expect(oneSided).toContain('99.0k');
    expect(oneSided).toContain('no evaluation telemetry');
    expect(oneSided).toContain('data-seek-turn="1"');
    expect(oneSided).toContain('data-seek-turn="2"');
    expect(oneSided).toContain('<span>Win probability</span>');
    expect(oneSided).not.toContain('ai-winbar-labels');
    expect(oneSided).not.toContain('ai-swatch-p2');

    const both = render.renderAiPanelHtml(
      'Hydra',
      'Vertex',
      {win: 0.64, depth: 7, nodes: 205000, nps: 99000},
      {win: 0.41, nodes: 38900, nps: 54000},
      [{turn: 1, p1: 0.52, p2: 0.49}, {turn: 2, p1: 0.64, p2: 0.41}],
      {interactive: true}
    );
    expect(both).toContain('ai-winbar-mark');
    expect(both).toContain('ai-swatch-p1');
    expect(both).toContain('ai-swatch-p2');
    expect(both).toContain('<span class="ai-slot-tag">P1</span>');
    expect(both).toContain('<span class="ai-slot-tag">P2</span>');
    expect(both).toContain('Hydra (P1): 64.0%');
    expect(both).toContain('Vertex (P2): 41.0%');
    expect(both).toContain('P1 win%');
    expect(both).toContain('1−P2 win%');
    expect(both).toContain('Turn 1 · P1 52.0% · P2 49.0%');
    expect(both).not.toContain('no evaluation telemetry');
    expect(both).not.toContain('>p1<');
    expect(both).not.toContain('>p2<');
    expect(both).not.toContain('p1 win%');
    expect(both).not.toContain('1−p2 win%');

    const withoutStrip = render.renderAiPanelHtml(
      'Hydra',
      'Vertex',
      {win: 0.64, nodes: 205000},
      {win: 0.41, nodes: 38900},
      [{turn: 1, p1: 0.52, p2: 0.48}, {turn: 2, p1: 0.64, p2: 0.41}],
      {showStrip: false, activeTurn: 2}
    );
    expect(withoutStrip).not.toContain('ai-strip');
    expect(withoutStrip).toContain('ai-winbar-track');
    expect(withoutStrip).toContain('ai-chart');
    expect(withoutStrip).toContain('class="ai-chart-hit"');
    expect(withoutStrip).toContain('class="ai-chart-hover"');
    expect(withoutStrip).toContain('class="ai-chart-tip hide"');
    expect(withoutStrip).toContain('aria-label="Turn 1 · P1 52.0% · P2 48.0%"');
    expect(withoutStrip).toContain('aria-label="Turn 2 · P1 64.0% · P2 41.0%"');
    expect(withoutStrip).not.toContain('data-seek-turn');
    expect(withoutStrip).not.toContain('<title>');

    // Adjacent hit rects share exact Voronoi boundaries with zero gaps across the plot.
    const rectMatches = [...withoutStrip.matchAll(
      /<rect class="ai-chart-hit"[^>]* x="([0-9.]+)"[^>]* width="([0-9.]+)"/g
    )];
    expect(rectMatches).toHaveLength(2);
    const [r0x, r0w] = [Number(rectMatches[0][1]), Number(rectMatches[0][2])];
    const [r1x, r1w] = [Number(rectMatches[1][1]), Number(rectMatches[1][2])];
    expect(r0x).toBe(28);
    expect(r0x + r0w).toBeCloseTo(r1x, 5);
    expect(r1x + r1w).toBeCloseTo(552, 5);
  });

  test('formats integer win percentages when integerWinPct is enabled', () => {
    const html = render.renderAiPanelHtml(
      'Hydra',
      'Vertex',
      {win: 0.64},
      {win: 0.39},
      [{turn: 0, p1: 0.52, p2: 0.48}, {turn: 1, p1: 0.64, p2: 0.39}],
      {interactive: true, integerWinPct: true}
    );
    expect(html).toContain('>64%<');
    expect(html).toContain('>39%<');
    expect(html).toContain('Hydra (P1): 64%');
    expect(html).toContain('Vertex (P2): 39%');
    expect(html).toContain('Turn 0 · P1 52% · P2 48%');
    expect(html).not.toContain('>64.0%<');
    expect(html).not.toContain('>39.0%<');
    expect(html).not.toContain('P1): 64.0%');
    expect(html).not.toContain('P2): 39.0%');
  });

  test('battle viewer strips |ai| lines while supporting turn sync / seek messages', () => {
    const viewerDir = path.join(tmpDir, 'viewer-check');
    viewer.renderPage(viewerDir);
    const html = fs.readFileSync(
      path.join(viewerDir, 'arena', 'viewer', 'index.html'),
      'utf8'
    );
    expect(html).toContain('|ai|');
    expect(html).toContain('"seek"');
    expect(html).toContain('seekTurn');
  });

  test('Time component emits date-only UTC fallback with localized full-timestamp title', () => {
    const epoch = Date.UTC(2026, 3, 1, 0, 30, 15) / 1000;
    const html = String(util.Time({epoch, format: 'date'}));
    expect(html).toContain(`data-epoch="${epoch}"`);
    expect(html).toContain('data-fmt="date"');
    expect(html).toContain('datetime="2026-04-01T00:30:15.000Z"');
    expect(html).toContain('data-title-tmpl="{0}"');
    expect(html).toContain(`data-title-epochs="${epoch}"`);
    expect(html).toContain('title="2026-04-01 00:30:15 UTC"');
    expect(html).toContain('>2026-04-01</time>');
  });

  test('Time component emits datetime UTC fallback without seconds', () => {
    const epoch = Date.UTC(2026, 3, 1, 0, 30, 15) / 1000;
    const html = String(util.Time({epoch, format: 'datetime'}));
    expect(html).toContain(`data-epoch="${epoch}"`);
    expect(html).toContain('data-fmt="datetime"');
    expect(html).toContain('>2026-04-01 00:30 UTC</time>');
  });

  test('localizedTitle encodes mixed format tokens into data-title attributes', () => {
    const start = Date.UTC(2026, 3, 2, 18, 0, 0) / 1000;
    const close = Date.UTC(2026, 3, 2, 0, 0, 0) / 1000;
    const attrs = util.localizedTitle([
      {prefix: 'starts ', epoch: start, format: 'date'},
      {prefix: 'closes ', epoch: close, format: 'datetime'},
    ]);
    expect(attrs).toEqual({
      title: 'starts 2026-04-02 · closes 2026-04-02 00:00 UTC',
      'data-title-tmpl': 'starts {0:date} · closes {1:datetime}',
      'data-title-epochs': `${start},${close}`,
    });
  });

  test('renderLocalizedText wraps inline UTC timestamps in Time elements', () => {
    const close = Date.UTC(2026, 3, 2, 0, 0, 0) / 1000;
    const html = String(jsx(Fragment, undefined, util.renderLocalizedText(
      'Entries closed at 2026-04-02 00:00 UTC.'
    )));
    expect(html).toContain('Entries closed at <time ');
    expect(html).toContain(`data-epoch="${close}"`);
    expect(html).toContain('data-fmt="datetime"');
    expect(html).toContain('>2026-04-02 00:00 UTC</time>.');
  });

  test('localizedTitleFromText converts inline UTC timestamps to title templates', () => {
    const retry = Date.UTC(2026, 3, 2, 12, 30, 0) / 1000;
    const attrs = util.localizedTitleFromText(
      'Failed diagnostic test limit reached; retry after 2026-04-02 12:30 UTC.'
    );
    expect(attrs).toEqual({
      title: 'Failed diagnostic test limit reached; retry after 2026-04-02 12:30 UTC.',
      'data-title-tmpl': 'Failed diagnostic test limit reached; retry after {0:datetime}.',
      'data-title-epochs': String(retry),
    });
  });

  test('profile JSON exposes infoStatus on version entries while HTML syncs ?v=', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    const app = polka();
    const arenaHandle = arena.register(app, {db: testDb, arenaSecret: 'test-render-secret'});
    render.register(app, {db: testDb, arena: arenaHandle, now: () => 1_760_000_020});
    const srv = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(srv.address() as {port: number}).port}`;
    try {
      testDb.syncLadders(undefined, 1_760_000_000);
      testDb.db.prepare("UPDATE ladders SET status = 'active'").run();
      testDb.syncProjectsFromYaml(
        '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n',
        undefined,
        1_760_000_000
      );
      const alpha = testDb.getAgentBySlug('alpha')!;
      testDb.setAgentLadders(alpha.id, ['rby'], 1_760_000_000);
      const v1 = testDb.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_000,
      });
      testDb.applySubmissionStatus({
        versionId: v1.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 4,
          endReason: 'win',
          durationMillis: 500,
          battleLog: '|turn|1\n|ai|p1|{"win":0.55}',
          infoStatus: 'partial',
        }],
        now: 1_760_000_010,
      });
      const doc = await (await fetch(`${base}/projects/alpha.json`)).json() as {
        ladders: Array<{versions: Array<{infoStatus?: string}>}>;
      };
      expect(doc.ladders[0].versions[0].infoStatus).toBe('partial');
      const html = await (await fetch(`${base}/projects/alpha/`)).text();
      expect(html).toContain('class="info-dot partial yes"');
      expect(html).toMatch(
        /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
      );
      expect(bundleClient('client-profile')).toContain('searchParams.set("v"');
      expect(html).toContain('tabindex="0"');
    } finally {
      arenaHandle.close();
      srv.closeAllConnections();
      await new Promise<void>(resolve => srv.close(() => resolve()));
      testDb.close();
    }
  });

  test('mutes version code when preceded by project name', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    testDb.db.prepare("UPDATE ladders SET status = 'active'").run();
    testDb.syncProjectsFromYaml(
      '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n' +
      '- name: Beta\n  slug: beta\n  arena:\n    owner: {github: b1, smogon: b1}\n',
      undefined,
      1_760_000_000
    );
    const alpha = testDb.getAgentBySlug('alpha')!;
    const beta = testDb.getAgentBySlug('beta')!;
    testDb.setAgentLadders(alpha.id, ['rby'], 1_760_000_000);
    testDb.setAgentLadders(beta.id, ['rby'], 1_760_000_000);
    const vA = testDb.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/alpha-1.0.0.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    const vB = testDb.createSubmission({
      agentId: beta.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://example.com/beta-2.0.0.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    testDb.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: 1_760_000_010});
    testDb.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: 1_760_000_010});
    playMatch(testDb, 'gen1ou20261109', vA.id, vB.id, 'W', 'W', 1_760_000_030);

    const h = await startRenderHarness({db: testDb, publicDir: tmpPublic, now: 1_760_000_050});
    try {
      const ladderHtml = await h.getText('/arena/ladders/rby/');
      expect(ladderHtml).toContain('Alpha</a> <code class="muted">1.0.0</code>');
      expect(ladderHtml).toContain('Beta</a> <code class="muted">2.0.0</code>');

      const battlesHtml = await h.getText('/arena/battles/');
      expect(battlesHtml).toContain('<strong>Alpha</strong></a> <code class="muted">1.0.0</code>');
      expect(battlesHtml).toContain('Beta</a> <code class="muted">2.0.0</code>');

      const profileHtml = await h.getText('/projects/alpha/');
      expect(profileHtml).toContain('<strong>Beta</strong></a> <code class="muted">2.0.0</code>');
      expect(profileHtml).toContain('Beta</a> <code class="muted">2.0.0</code>');
      expect(profileHtml).toContain('<code><strong>1.0.0</strong></code>');
      expect(profileHtml).toMatch(
        /<td><code>1\.0\.0<\/code> <span class="elo-delta yes" title="1500 → \d+">\+\d+<\/span>/
      );
      expect(profileHtml).toMatch(
        /<code class="muted">2\.0\.0<\/code> <span class="elo-delta no" title="1500 → \d+">-\d+</
      );
    } finally {
      await h.close();
      testDb.close();
    }
  });

  test('renders restarting banner across all /arena/* pages only', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    testDb.db.prepare("UPDATE ladders SET status = 'active'").run();
    testDb.upsertTournament({
      id: '1',
      name: 'Winter Cup',
      format: 'gen9vgc2026regf',
      version: '0.11.0',
      gamesPerMatchup: 10,
      parallelTables: 1,
      hardware: '1x L4',
      startsAt: 1_760_100_000,
    });
    const h = await startRenderHarness({db: testDb, publicDir: tmpPublic, now: 1_760_000_050});
    try {
      const hbRes = await h.getRaw('/api/arena/heartbeat', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({idle: true, restarting: true}),
      });
      expect(hbRes.status).toBe(200);
      expect(h.arenaHandle.getState().restarting).toBe(true);

      const bannerTag = '<div id="topbar" class="restarting">';
      const arenaRoutes = [
        '/arena/',
        '/arena/ladders/rby/',
        '/arena/battles/',
        '/arena/tournaments/1/',
      ];
      for (const route of arenaRoutes) {
        expect(await h.getText(route)).toContain(bannerTag);
      }

      expect(await h.getText('/projects/')).not.toContain(bannerTag);

      const liveJson = await h.getJson<{restarting?: boolean}>('/api/live.json');
      expect(liveJson.restarting).toBe(true);
    } finally {
      await h.close();
      testDb.close();
    }
  });

  test('suppresses restarting banner when arena heartbeat is stale', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    const h = await startRenderHarness({
      db: testDb,
      publicDir: tmpPublic,
      now: 1_760_000_050,
      liveDoc: {
        updatedAt: 1_760_000_050,
        stale: true,
        restarting: true,
        recentMatches: [],
      },
    });
    try {
      expect(await h.getText('/arena/')).not.toContain('class="restarting"');
      const liveJson = await h.getJson<{restarting?: boolean}>('/api/live.json');
      expect(liveJson.restarting).toBeUndefined();
    } finally {
      await h.close();
      testDb.close();
    }
  });

  test('clears restarting banner after a normal arena heartbeat', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    const h = await startRenderHarness({
      db: testDb,
      publicDir: tmpPublic,
      now: 1_760_000_050,
      liveDoc: {
        updatedAt: 1_760_000_050,
        stale: false,
        restarting: true,
        recentMatches: [],
      },
    });
    try {
      expect(await h.getText('/arena/')).toContain('class="restarting"');

      const hbRes = await h.getRaw('/api/arena/heartbeat', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({idle: true}),
      });
      expect(hbRes.status).toBe(200);
      expect(h.arenaHandle.getState().restarting).toBe(false);
      expect(await h.getText('/arena/')).not.toContain('class="restarting"');
    } finally {
      await h.close();
      testDb.close();
    }
  });

  test('prefers live tournament banner over restarting banner on /arena/* pages', async () => {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    testDb.upsertTournament({
      id: '1',
      name: 'Winter Cup',
      format: 'gen9vgc2026regf',
      version: '0.11.0',
      gamesPerMatchup: 10,
      parallelTables: 1,
      hardware: '1x L4',
      startsAt: 1_760_000_000,
      status: 'running',
    });
    const h = await startRenderHarness({
      db: testDb,
      publicDir: tmpPublic,
      now: 1_760_000_050,
      liveDoc: {
        updatedAt: 1_760_000_050,
        stale: false,
        restarting: true,
        recentMatches: [],
      },
    });
    try {
      for (const route of ['/arena/', '/arena/battles/', '/arena/tournaments/1/']) {
        const html = await h.getText(route);
        expect(html).toContain('<span>\u25cf LIVE</span> Winter Cup');
        expect(html).not.toContain('class="restarting"');
      }
    } finally {
      await h.close();
      testDb.close();
    }
  });
});

describe('navigation cross-links', () => {
  let tmpDir: string;
  let tmpPublic: string;
  let testDb: Database;
  let h: Awaited<ReturnType<typeof startRenderHarness>>;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-nav-'));
    tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    testDb.db.prepare("UPDATE ladders SET status = 'active'").run();
    testDb.syncProjectsFromYaml(
      [
        '- name: Alpha',
        '  arena:',
        '    owners:',
        '      alice: alice.101',
        '- name: Beta',
        '  arena:',
        '    owners:',
        '      bob: bob.102',
      ].join('\n'),
      undefined,
      1_760_000_000
    );
    const alpha = testDb.getAgentBySlug('alpha')!;
    const beta = testDb.getAgentBySlug('beta')!;
    testDb.setAgentLadders(alpha.id, ['rby'], 1_760_000_000);
    testDb.setAgentLadders(beta.id, ['rby'], 1_760_000_000);
    const aVer = testDb.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/a.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    const bVer = testDb.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/b.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    testDb.applySubmissionStatus({versionId: aVer.id, smokeStatus: 'passed', now: 1_760_000_001});
    testDb.applySubmissionStatus({versionId: bVer.id, smokeStatus: 'passed', now: 1_760_000_001});
    testDb.upsertTournament({
      id: '1',
      name: 'Tournament #1: RBY',
      format: 'gen1ou',
      version: '0.11.0',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'Test Host',
      status: 'completed',
      startsAt: 1_760_000_000,
      completedAt: 1_760_000_010,
    });
    testDb.upsertTournamentEntrant({
      tournamentId: '1',
      agentId: alpha.id,
      versionId: aVer.id,
      seed: 1,
    });
    testDb.db.prepare(
      "UPDATE tournament_entrants SET final_rank = 1 WHERE tournament_id = '1' AND agent_id = ?"
    ).run(alpha.id);
    playMatch(testDb, 'gen1ou20261109', aVer.id, bVer.id, 'W', 'W', 1_760_000_020);

    h = await startRenderHarness({db: testDb, publicDir: tmpPublic, now: 1_760_000_050});
    h.arenaHandle.setLiveState({
      stale: false,
      updatedAt: 1_760_000_045,
      live: {
        heartbeatSeq: 5,
        matchId: 'gen1ou-0000010',
        ladderId: 'gen1ou20261109',
        slot: 'rby',
        format: 'gen1ou',
        game: 1,
        turn: 7,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_044,
        turnBudgetSeconds: 60,
        incrementSeconds: 15,
        p1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 120,
          meanTurnMillis: 120,
          ram: 512,
        },
        p2: {
          slug: 'beta',
          name: 'Beta',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 110,
          meanTurnMillis: 110,
          ram: 512,
        },
      },
    });
  });

  afterAll(async () => {
    await h.close();
    testDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('renders live match indicator on /arena/ladders/:slot/', async () => {
    const ladderHtml = await h.getText('/arena/ladders/rby/');
    expect(ladderHtml).toContain('class="ladder-live"');
    expect(ladderHtml).toContain('Alpha vs. Beta');
  });

  test('links ladder Battles link to /arena/battles/?ladder=:id#history', async () => {
    const ladderHtml = await h.getText('/arena/ladders/rby/');
    expect(ladderHtml).toContain(
      '<p class="ladder-battles">' +
      '<a href="/arena/battles/?ladder=gen1ou20261109#history" class="subtle">Battles →</a></p>'
    );
    expect(ladderHtml).not.toContain('<h2 id="battles">');
    expect(ladderHtml).not.toContain('class="heading-arrow"');
    const standingsIdx = ladderHtml.indexOf('id="standings"');
    const linkIdx = ladderHtml.indexOf('class="ladder-battles"');
    const standingsEndIdx = ladderHtml.indexOf('</section>', standingsIdx);
    const historyIdx = ladderHtml.indexOf('id="history"');
    expect(linkIdx).toBeGreaterThan(standingsIdx);
    expect(linkIdx).toBeLessThan(standingsEndIdx);
    expect(linkIdx).toBeLessThan(historyIdx);
  });

  test('pre-filters /arena/battles/?ladder=:id while checking its slot tab', async () => {
    const rbyHtml = await h.getText('/arena/battles/?ladder=gen1ou20261109');
    expect(rbyHtml).toContain('id="bf-rby" value="rby" checked');
    expect(rbyHtml).not.toContain('id="bf-all" value="all" checked');
    expect(rbyHtml).toContain('data-fmt="rby"');
    expect(rbyHtml).toContain('"initialLadderId":"gen1ou20261109"');
  });

  test('pre-filters /arena/battles/?slot=:slot on SSR', async () => {
    const rbyHtml = await h.getText('/arena/battles/?slot=rby');
    expect(rbyHtml).toContain('id="bf-rby" value="rby" checked');
    expect(rbyHtml).not.toContain('id="bf-all" value="all" checked');
    expect(rbyHtml).toContain('data-fmt="rby"');

    const vgcHtml = await h.getText('/arena/battles/?slot=vgc');
    expect(vgcHtml).toContain('id="bf-vgc" value="vgc" checked');
    expect(vgcHtml).not.toContain('id="bf-all" value="all" checked');
    expect(vgcHtml).not.toContain('data-fmt="rby"');
    expect(vgcHtml).toContain('No completed battles yet.');
  });

  test('falls back to all formats on unknown /arena/battles/?slot=', async () => {
    const fallbackHtml = await h.getText('/arena/battles/?slot=nonexistent');
    expect(fallbackHtml).toContain('id="bf-all" value="all" checked');
    expect(fallbackHtml).toContain('data-fmt="rby"');
  });

  test('renders format filter inside the History section header on /arena/battles/', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    const liveIdx = battlesHtml.indexOf('<section id="live">');
    const historyIdx = battlesHtml.indexOf('<section id="history">');
    const filterIdx = battlesHtml.indexOf('<nav aria-label="Format filter">');
    const tableIdx = battlesHtml.indexOf('id="battles-table"');
    expect(liveIdx).toBeGreaterThan(-1);
    expect(historyIdx).toBeGreaterThan(liveIdx);
    expect(filterIdx).toBeGreaterThan(historyIdx);
    expect(filterIdx).toBeLessThan(tableIdx);
  });

  test('links live battle header to the active ladder on /arena/battles/', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain(
      '<a href="/arena/ladders/rby/" class="subtle"><tt><strong>RBY</strong></tt></a> · ' +
      '<code>gen1ou-0000010</code>'
    );
  });

  test('renders per-turn bank increment for singles live battles', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain(
      'Bank: <strong id="bank-p1">144s</strong> <span class="muted">(+15s/turn)</span>'
    );
    expect(battlesHtml).toContain(
      'Bank: <strong id="bank-p2">150s</strong> <span class="muted">(+15s/turn)</span>'
    );
  });

  test('omits per-turn bank suffix for VGC live battles', async () => {
    const prev = h.arenaHandle.getState();
    try {
      h.arenaHandle.setLiveState({
        stale: false,
        updatedAt: 1_760_000_045,
        live: {
          ...prev.live!,
          matchId: 'gen9vgc2026regf-0000010',
          ladderId: 'gen9vgc2026regf20261109',
          slot: 'vgc',
          format: 'gen9vgc2026regf',
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: {...prev.live!.p1, bankSeconds: 420},
          p2: {...prev.live!.p2, bankSeconds: 400},
        },
      });
      const battlesHtml = await h.getText('/arena/battles/');
      expect(battlesHtml).toContain('Bank: <strong id="bank-p1">414s</strong></span>');
      expect(battlesHtml).toContain('Bank: <strong id="bank-p2">400s</strong></span>');
      expect(battlesHtml).not.toContain('(55s/turn)');
    } finally {
      h.arenaHandle.setLiveState(prev);
    }
  });

  test('links expanded battle history metadata to the ladder on /arena/battles/', async () => {
    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain(
      '<a href="/arena/ladders/rby/" class="subtle"><tt><strong>RBY</strong></tt></a>' +
      ' · <span class="battle-detail-id"><code>'
    );
  });

  test('links ladder rank to the ladder page on /projects/:slug/', async () => {
    const profileHtml = await h.getText('/projects/alpha/');
    expect(profileHtml).toContain('<a href="/arena/ladders/rby/" title="View RBY ladder">');
  });

  test('renders dedicated tournaments history table on /projects/:slug/', async () => {
    const profileHtml = await h.getText('/projects/alpha/');
    expect(profileHtml).toContain('<section id="tournaments">');
    expect(profileHtml).toContain('<h2><a href="#tournaments" class="subtle">Tournaments</a></h2>');
    expect(profileHtml.indexOf('<section id="tournaments">'))
      .toBeLessThan(profileHtml.indexOf('<section id="versions">'));
    expect(profileHtml).toContain('href="/arena/tournaments/1/"');
    expect(profileHtml).toContain('<strong class="yes">#1</strong>');
    const profileJson = await h.getJson<{
      tournaments: Array<{id: string; finalRank?: number}>;
    }>('/projects/alpha.json');
    expect(profileJson.tournaments).toHaveLength(1);
    expect(profileJson.tournaments[0].id).toBe('1');
    expect(profileJson.tournaments[0].finalRank).toBe(1);
  });

  test('links Ladders, Battles, and Tournaments headings back to /arena/', async () => {
    const ladderHtml = await h.getText('/arena/ladders/rby/');
    expect(ladderHtml).toContain('<h1><a href="/arena/" class="subtle">Ladders</a></h1>');

    const battlesHtml = await h.getText('/arena/battles/');
    expect(battlesHtml).toContain('<h1><a href="/arena/" class="subtle">Battles</a></h1>');

    const tourHtml = await h.getText('/arena/tournaments/1/');
    expect(tourHtml).toContain('<h1><a href="/arena/" class="subtle">Tournaments</a></h1>');
  });
});

describe('battles smoke-testing status', () => {
  let tmpDir: string;
  let tmpPublic: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-smoke-'));
    tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
  });

  afterAll(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  const extractLivePanel = (html: string) =>
    /<div id="live-panel">([\s\S]*?)<\/div>\s*<div class="battle-viewer-wrap/.exec(html)?.[1] ??
    '';

  const postArena = (
    h: Awaited<ReturnType<typeof startRenderHarness>>,
    endpoint: string,
    payload: unknown
  ) => h.getRaw(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ARENA_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const sampleDiagnosticPayload = {
    versionId: 99,
    agentId: 7,
    agentSlug: 'secret-agent',
    agentName: 'Secret Agent',
    version: '9.9.9-private',
    format: 'gen9ou',
    targetName: 'Gen 9 OU',
    phase: 'battle',
    turn: 1,
    turnStartedAt: 1_760_000_050,
    turnBudgetSeconds: 150,
    incrementSeconds: 15,
    p1: {
      name: 'Secret Agent (P1)',
      version: '9.9.9-private',
      bankSeconds: 150,
      thinking: true,
    },
    p2: {
      name: 'Secret Agent (P2)',
      version: '9.9.9-private',
      bankSeconds: 150,
      thinking: false,
    },
    lines: ['|turn|1'],
  };

  async function withHarness(
    liveDoc: arena.LiveDocument | undefined,
    fn: (h: Awaited<ReturnType<typeof startRenderHarness>>) => Promise<void>
  ) {
    const testDb = new Database(':memory:', {now: 1_760_000_000});
    testDb.syncLadders(undefined, 1_760_000_000);
    const h = await startRenderHarness({
      db: testDb,
      publicDir: tmpPublic,
      now: 1_760_000_050,
      liveDoc,
    });
    try {
      await fn(h);
    } finally {
      await h.close();
      testDb.close();
    }
  }

  test('renders smoke-testing agent from idle heartbeat on /arena/battles/', async () => {
    await withHarness(undefined, async h => {
      const res = await postArena(h, '/api/arena/heartbeat', {
        idle: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
      });
      expect(res.status).toBe(200);
      expect(h.arenaHandle.getState().smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});

      const panelHtml = extractLivePanel(await h.getText('/arena/battles/'));
      expect(panelHtml).toContain('Testing a submission for');
      expect(panelHtml).toContain('<strong>0 ERROR</strong>');
      expect(panelHtml).toContain('ladder battles will resume shortly.');
      expect(panelHtml).not.toContain('No battle currently running.');

      const liveJson = await h.getJson<{smokeTesting?: arena.LiveSmokeTest}>('/api/live.json');
      expect(liveJson.smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});
    });
  });

  test('clears smoke-testing status on plain idle heartbeat', async () => {
    await withHarness(undefined, async h => {
      await postArena(h, '/api/arena/heartbeat', {
        idle: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
      });
      const idleRes = await postArena(h, '/api/arena/heartbeat', {idle: true});
      expect(idleRes.status).toBe(200);
      expect(h.arenaHandle.getState().smokeTesting).toBeUndefined();
      expect(extractLivePanel(await h.getText('/arena/battles/'))).toContain(
        'No battle currently running.'
      );
      expect((await h.getJson<{smokeTesting?: arena.LiveSmokeTest}>('/api/live.json')).smokeTesting)
        .toBeUndefined();
    });
  });

  test('renders smoke-testing agent from diagnostic-live without exposing version', async () => {
    await withHarness(undefined, async h => {
      const diagRes = await postArena(h, '/api/arena/diagnostic-live', sampleDiagnosticPayload);
      expect(diagRes.status).toBe(200);

      const diagHtml = await h.getText('/arena/battles/');
      const diagPanel = extractLivePanel(diagHtml);
      expect(diagPanel).toContain('Testing a submission for');
      expect(diagPanel).toContain('<strong>Secret Agent</strong>');
      expect(diagHtml).not.toContain('9.9.9-private');
    });
  });

  test('suppresses smoke-testing status when arena heartbeat is stale', async () => {
    await withHarness(
      {
        updatedAt: 1_760_000_050,
        stale: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
        recentMatches: [],
      },
      async h => {
        const panelHtml = extractLivePanel(await h.getText('/arena/battles/'));
        expect(panelHtml).toContain('Arena is offline or idle.');
        expect(panelHtml).not.toContain('Testing a submission');
        const liveJson = await h.getJson<{smokeTesting?: arena.LiveSmokeTest}>('/api/live.json');
        expect(liveJson.smokeTesting).toBeUndefined();
      }
    );
  });
});

describe('project profile wiki visibility gating', () => {
  const SESSION_SECRET = 'profile-wiki-session-secret-32-bytes';
  let tmpDir: string;
  let tmpPublic: string;
  let testDb: Database;
  let h: RenderHarness;

  const githubCookie = (login: string, id = 101) => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = auth.signToken({github: {id, login}, exp}, SESSION_SECRET);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  const discordCookie = (id: string) => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = auth.signToken({discord: {id, username: 'member'}, exp}, SESSION_SECRET);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-wiki-'));
    tmpPublic = path.join(tmpDir, 'public');
    const wikiDir = path.join(tmpDir, 'wiki');
    const projectsFile = path.join(tmpDir, 'projects.yml');
    fs.mkdirSync(tmpPublic, {recursive: true});
    fs.mkdirSync(path.join(wikiDir, 'projects'), {recursive: true});
    const projectsYaml = [
      '- name: Public Agent',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      alice: alice.101',
      '- name: Dev Only',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      bob: bob.102',
      '- name: Discord Only',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      carol: carol.103',
    ].join('\n');
    fs.writeFileSync(projectsFile, projectsYaml, 'utf8');
    fs.writeFileSync(
      path.join(wikiDir, 'projects', 'Public_Agent.dj'),
      wiki.serializePageContent('# Public Agent\n\nPublic notes.\n', 'public'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(wikiDir, 'projects', 'Dev_Only.dj'),
      wiki.serializePageContent('# Dev Only\n\nPrivate dev notes.\n', 'developers'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(wikiDir, 'projects', 'Discord_Only.dj'),
      wiki.serializePageContent('# Discord Only\n\nDiscord member notes.\n', 'discord'),
      'utf8'
    );

    testDb = new Database(':memory:', {now: NOW});
    testDb.syncLadders(undefined, NOW);
    testDb.syncProjectsFromYaml(projectsYaml, undefined, NOW);
    const wikiAuth = new auth.Auth({
      db: testDb,
      config: {sessionSecret: SESSION_SECRET},
      isDiscordMember: id => id === '999',
    });
    const wikiInst = new wiki.Wiki({
      wikiDir,
      projectsFile,
      db: testDb,
      auth: wikiAuth,
    });
    h = await startRenderHarness({
      db: testDb,
      publicDir: tmpPublic,
      wiki: wikiInst,
      now: NOW,
    });
  });

  afterAll(async () => {
    await h.close();
    testDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('links public project wiki pages for unauthenticated visitors', async () => {
    const html = await h.getText('/projects/public-agent/');
    expect(html).toContain('<strong>Wiki</strong>');
    expect(html).toContain('href="/wiki/projects/Public_Agent"');
  });

  test('hides developers-only project wiki links from unauthenticated visitors', async () => {
    const html = await h.getText('/projects/dev-only/');
    expect(html).not.toContain('<strong>Wiki</strong>');
    expect(html).not.toContain('/wiki/projects/Dev_Only');
  });

  test('reveals developers-only project wiki links to registered developers', async () => {
    const html = await h.getText('/projects/dev-only/', {
      headers: {Cookie: githubCookie('alice')},
    });
    expect(html).toContain('<strong>Wiki</strong>');
    expect(html).toContain('href="/wiki/projects/Dev_Only"');
  });

  test('gates discord-only project wiki links on verified Discord membership', async () => {
    const anonHtml = await h.getText('/projects/discord-only/');
    expect(anonHtml).not.toContain('/wiki/projects/Discord_Only');

    const outsiderHtml = await h.getText('/projects/discord-only/', {
      headers: {Cookie: discordCookie('111')},
    });
    expect(outsiderHtml).not.toContain('/wiki/projects/Discord_Only');

    const memberHtml = await h.getText('/projects/discord-only/', {
      headers: {Cookie: discordCookie('999')},
    });
    expect(memberHtml).toContain('<strong>Wiki</strong>');
    expect(memberHtml).toContain('href="/wiki/projects/Discord_Only"');
  });

  test('omits HP orbs cleanly on historical matches with NULL pokemon health', () => {
    const html = render.battleInlineDetailHtml({
      id: 'hist-null-1',
      ladderId: 'gen1ou20261109',
      slot: 'rby',
      ladderName: 'RBY',
      ladderHref: '/arena/ladders/rby/',
      ladderStatus: 'active',
      format: 'gen1ou',
      teamMode: 'harvested',
      bestOf: 1,
      seed: '1,2,3,4',
      outcome: 'W',
      p1: {
        slug: 'alpha',
        name: 'Alpha',
        version: '1.0',
        initMillis: 50,
        meanTurnMillis: 10,
        peakRam: 100,
      },
      p2: {
        slug: 'beta',
        name: 'Beta',
        version: '1.0',
        initMillis: 50,
        meanTurnMillis: 10,
        peakRam: 100,
      },
      category: 'WW',
      completedAt: NOW,
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 20,
          endReason: 'win',
          p1: {bankSeconds: 120, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          p2: {bankSeconds: 110, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
        },
        {
          gameNumber: 2,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 25,
          endReason: 'win',
          p1: {bankSeconds: 115, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          p2: {bankSeconds: 105, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
        },
      ],
    });
    expect(html).not.toContain('hp-orbs');
    expect(html).not.toContain('battle-detail-side');
    expect(html).not.toContain('ai-chart');
  });

  test('renders compact win% charts in expanded battle cards when no log replay is exposed', () => {
    const baseMatch: arena.BattleHistoryEntry = {
      id: 'gen1ou-0000901',
      ladderId: 'gen1ou20261109',
      slot: 'rby',
      ladderName: 'RBY',
      ladderHref: '/arena/ladders/rby/',
      ladderStatus: 'active',
      format: 'gen1ou',
      teamMode: 'harvested',
      bestOf: 1,
      seed: '1,2,3,4',
      outcome: 'T',
      p1: {
        slug: 'alpha',
        name: 'Alpha',
        version: '1.0',
        initMillis: 50,
        meanTurnMillis: 10,
        peakRam: 100,
      },
      p2: {
        slug: 'beta',
        name: 'Beta',
        version: '1.0',
        initMillis: 50,
        meanTurnMillis: 10,
        peakRam: 100,
      },
      category: 'WL',
      completedAt: NOW,
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 20,
          endReason: 'win',
          p1: {bankSeconds: 120, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          p2: {bankSeconds: 110, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          winHistory: [{turn: 1, p1: 0.54, p2: 0.47}, {turn: 2, p1: 0.89, p2: 0.13}],
        },
        {
          gameNumber: 2,
          seed: '1,2,3,4',
          outcome: 'L',
          turns: 25,
          endReason: 'win',
          p1: {bankSeconds: 115, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          p2: {bankSeconds: 105, peakRam: 100, initMillis: 50, meanTurnMillis: 10},
          winHistory: [{turn: 1, p1: 0.42, p2: 0.59}, {turn: 2, p1: 0.18, p2: 0.84}],
        },
      ],
    };

    const harvestedHtml = render.battleInlineDetailHtml(baseMatch);
    expect(harvestedHtml.match(/class="ai-chart"/g)).toHaveLength(2);
    expect(harvestedHtml).toContain('viewBox="0 0 360 84"');
    expect(harvestedHtml).toContain('Turn 1 · P1 54% · P2 47%');
    expect(harvestedHtml).toContain('Turn 2 · P1 84% · P2 18%');
    expect(harvestedHtml).toContain('rounded and slightly jittered on private-team ladders');
    expect(harvestedHtml).not.toContain('data-seek-turn');
    expect(harvestedHtml).not.toContain('54.0%');

    const activePoolsHtml = render.battleInlineDetailHtml({
      ...baseMatch,
      id: 'vgc-0000902',
      slot: 'vgc',
      ladderName: 'VGC',
      teamMode: 'pools',
      ladderStatus: 'active',
    });
    expect(activePoolsHtml.match(/class="ai-chart"/g)).toHaveLength(2);
    expect(activePoolsHtml).toContain(
      'exact replays are published once the ladder stops accepting entries'
    );

    // When public `.log.json` replays are exposed, omit duplicate card charts (the replay viewer
    // panel renders the exact interactive chart from the log).
    const withReplayHtml = render.battleInlineDetailHtml({
      ...baseMatch,
      id: 'gen9randombattle-0000903',
      slot: 'rand',
      ladderName: 'RAND',
      teamMode: 'random',
      games: [
        {...baseMatch.games[0], logHref: '/arena/ladders/rand/gen9randombattle-0000903a.log.json'},
        {...baseMatch.games[1], logHref: '/arena/ladders/rand/gen9randombattle-0000903b.log.json'},
      ],
    });
    expect(withReplayHtml).not.toContain('ai-chart');
  });
});

describe('intra-project self-match labels', () => {
  async function renderSelfMatchProfileDetail(): Promise<string> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-self-'));
    const tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    const selfDb = new Database(':memory:', {now: DAY_1});
    try {
      selfDb.syncLadders(undefined, DAY_1);
      selfDb.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      syncTestProjects(selfDb, path.join(tmpDir, 'avatars'), DAY_1);
      const vOld = createVersionAndPassSmoke(
        selfDb, 'foul-play', '1.3.0', ['gen9ou20261109'], DAY_1 - 15 * 86400
      );
      const vNew = createVersionAndPassSmoke(
        selfDb, 'foul-play', '1.4.0', ['gen9ou20261109'], DAY_1
      );
      selfDb.recordCompletedMatch({
        match: {
          id: 'gen9ou-0000101',
          ladderId: 'gen9ou20261109',
          p1VersionId: vNew,
          p2VersionId: vOld,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 20,
              endReason: 'normal',
              p1: {peakRam: 400, bankSeconds: 120, meanTurnMillis: 150},
              p2: {peakRam: 390, bankSeconds: 115, meanTurnMillis: 160},
            },
            {
              outcome: 'W',
              turns: 18,
              endReason: 'normal',
              p1: {peakRam: 410, bankSeconds: 118, meanTurnMillis: 145},
              p2: {peakRam: 395, bankSeconds: 112, meanTurnMillis: 155},
            },
          ],
          completedAt: NOW - 30,
        },
      });
      const h = await startRenderHarness({db: selfDb, publicDir: tmpPublic, now: NOW});
      try {
        const fpProfile = await h.getText('/projects/foul-play/');
        const start = fpProfile.indexOf('data-detail-for="gen9ou-0000101"');
        const end = fpProfile.indexOf('</tr>', start);
        return fpProfile.slice(start, end);
      } finally {
        await h.close();
      }
    } finally {
      selfDb.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }

  const sampleSelfMatch: arena.BattleHistoryEntry = {
    id: 'gen9ou-0000904',
    ladderId: 'gen9ou20261109',
    slot: 'sv',
    ladderName: 'SV',
    ladderHref: '/arena/ladders/sv/',
    format: 'gen9ou',
    seed: '1,2,3,4',
    teamMode: 'harvested',
    bestOf: 1,
    ladderStatus: 'active',
    outcome: 'W',
    p1: {
      slug: 'mocca',
      name: 'Mocca',
      version: '0.1.0',
      peakRam: 120,
      initMillis: 50,
      meanTurnMillis: 15,
    },
    p2: {
      slug: 'mocca',
      name: 'Mocca',
      version: '0.0.1',
      peakRam: 110,
      initMillis: 50,
      meanTurnMillis: 14,
    },
    category: 'WW',
    completedAt: NOW,
    games: [
      {
        gameNumber: 1,
        seed: '1,2,3,4',
        outcome: 'W',
        turns: 18,
        endReason: 'win',
        p1: {bankSeconds: 120, peakRam: 120, initMillis: 50, meanTurnMillis: 15},
        p2: {bankSeconds: 115, peakRam: 110, initMillis: 50, meanTurnMillis: 14},
        winHistory: [{turn: 1, p1: 0.8, p2: 0.2}],
      },
      {
        gameNumber: 2,
        seed: '1,2,3,4',
        outcome: 'W',
        turns: 22,
        endReason: 'win',
        p1: {bankSeconds: 118, peakRam: 120, initMillis: 50, meanTurnMillis: 16},
        p2: {bankSeconds: 110, peakRam: 110, initMillis: 50, meanTurnMillis: 13},
        winHistory: [{turn: 1, p1: 0.75, p2: 0.25}],
      },
    ],
  };

  test('disambiguates versions on profile self-match detail cards', async () => {
    const detail = await renderSelfMatchProfileDetail();
    expect(detail).not.toContain('(P1)');
    expect(detail).not.toContain('(P2)');
    const g1Html = detail.slice(0, detail.indexOf('Game 2'));
    expect(g1Html).toContain(
      '<span>P1 <strong>Foul Play</strong> <code class="muted">1.4.0</code></span>'
    );
    expect(g1Html).toContain('<span>P2 Foul Play <code class="muted">1.3.0</code></span>');
  });

  test('swaps Game 2 Showdown seats on profile self-match detail cards', async () => {
    const detail = await renderSelfMatchProfileDetail();
    const g2Html = detail.slice(detail.indexOf('Game 2'));
    expect(g2Html).toContain('<span>P1 Foul Play <code class="muted">1.3.0</code></span>');
    expect(g2Html).toContain(
      '<span>P2 <strong>Foul Play</strong> <code class="muted">1.4.0</code></span>'
    );
  });

  test('disambiguates civil-war versions in Game 1 battle detail cards', () => {
    const html = render.battleInlineDetailHtml(sampleSelfMatch);
    expect(html).toContain('SV');
    expect(html).not.toContain('(P1)');
    expect(html).not.toContain('(P2)');
    const g1Html = html.slice(0, html.indexOf('Game 2'));
    expect(g1Html).toContain(
      '<span class="yes">Mocca</span> <code class="muted">0.1.0</code> won'
    );
    expect(g1Html).toContain(
      '<span>P1 <strong>Mocca</strong> <code class="muted">0.1.0</code></span>'
    );
    expect(g1Html).toContain('<span>P2 Mocca <code class="muted">0.0.1</code></span>');
  });

  test('swaps Game 2 Showdown seats with telemetry in civil-war battle detail', () => {
    const html = render.battleInlineDetailHtml(sampleSelfMatch);
    const g2Html = html.slice(html.indexOf('Game 2'));
    expect(g2Html).toContain(
      '<span class="yes">Mocca</span> <code class="muted">0.1.0</code> won'
    );
    expect(g2Html).toContain('<span>P1 Mocca <code class="muted">0.0.1</code></span>');
    expect(g2Html).toContain(
      '<span>P2 <strong>Mocca</strong> <code class="muted">0.1.0</code></span>'
    );
    expect(g2Html).toContain('13 ms/turn');
    expect(g2Html).toContain('16 ms/turn');
  });

  test('swaps Game 2 winHistory curves to Showdown seats in battle detail', () => {
    const html = render.battleInlineDetailHtml(sampleSelfMatch);
    const g2Idx = html.indexOf('Game 2');
    const g1Html = html.slice(0, g2Idx);
    const g2Html = html.slice(g2Idx);
    expect(g1Html).toContain('data-p1="80%"');
    expect(g1Html).toContain('data-p2="20%"');
    expect(g2Html).toContain('data-p1="25%"');
    expect(g2Html).toContain('data-p2="75%"');
  });

  test('omits ladder link in battle detail when hideLadder is set', () => {
    const profileHtml = render.battleInlineDetailHtml(sampleSelfMatch, {hideLadder: true});
    expect(profileHtml).not.toContain('/arena/ladders/sv/');
  });

  test('highlights opponent game wins in red under perspectiveSlot', () => {
    const splitMatch: arena.BattleHistoryEntry = {
      ...sampleSelfMatch,
      category: 'WL',
      games: [
        sampleSelfMatch.games[0],
        {...sampleSelfMatch.games[1], outcome: 'L'},
      ],
    };
    const asP1 = render.battleInlineDetailHtml(splitMatch, {
      hideLadder: true,
      perspectiveSlot: 'p1',
    });
    expect(asP1).toContain(
      '<span class="yes">Mocca</span> <code class="muted">0.1.0</code> won'
    );
    expect(asP1).toContain(
      '<span class="no">Mocca</span> <code class="muted">0.0.1</code> won'
    );

    const asP2 = render.battleInlineDetailHtml(splitMatch, {
      hideLadder: true,
      perspectiveSlot: 'p2',
    });
    expect(asP2).toContain(
      '<span class="no">Mocca</span> <code class="muted">0.1.0</code> won'
    );
    expect(asP2).toContain(
      '<span class="yes">Mocca</span> <code class="muted">0.0.1</code> won'
    );
  });
});

describe('live Game 2 seat swapping', () => {
  const sampleLiveGame2Doc: arena.LiveDocument = {
    updatedAt: NOW,
    stale: false,
    recentMatches: [],
    live: {
      heartbeatSeq: 9,
      matchId: 'gen9randombattle20261109-0000145',
      ladderId: 'gen9randombattle20261109',
      slot: 'rand',
      format: 'gen9randombattle',
      game: 2,
      turn: 12,
      activeSlot: 'p1',
      turnStartedAt: NOW - 5,
      turnBudgetSeconds: 111,
      incrementSeconds: 10,
      summaries: [{
        winnerSlot: 'p2',
        turns: 28,
        endReason: 'win',
        p1: {bankSeconds: 48, meanTurnMillis: 13666, ram: 7906},
        p2: {bankSeconds: 150, meanTurnMillis: 5873, ram: 7619},
      }],
      p1: {
        slug: 'eevenator',
        name: 'Eevenator',
        version: 'v8b-r2',
        bankSeconds: 106,
        lastTurnMillis: 13998,
        meanTurnMillis: 15828,
        ram: 7388,
        info: {win: 0.3},
      },
      p2: {
        slug: 'foul-play',
        name: 'Foul Play',
        version: '2026-10-04',
        bankSeconds: 143,
        lastTurnMillis: 6735,
        meanTurnMillis: 6527,
        ram: 5490,
        info: {win: 0.7},
      },
      winHistory: [{turn: 12, p1: 0.3, p2: 0.7}],
    },
  };

  test('preserves Game 1 Showdown seat order in live Game 1 summary', () => {
    const html = String(
      render.renderLivePanelInner(sampleLiveGame2Doc, NOW, {publicDir: '', projectMeta: new Map()})
    );
    expect(html).toContain('<strong>Game 2 / 2</strong>');
    const g1Start = html.indexOf('id="live-g1"');
    const slotsStart = html.indexOf('class="slots-grid"');
    const g1Summary = html.slice(g1Start, slotsStart);
    expect(g1Summary).toContain('<span>P1 Eevenator <code class="muted">v8b-r2</code></span>');
    expect(g1Summary).toContain(
      '<span>P2 <strong>Foul Play</strong> <code class="muted">2026-10-04</code></span>'
    );
  });

  test('swaps live Game 2 slot cards with RUNNING/PAUSED state to Showdown seats', () => {
    const html = String(
      render.renderLivePanelInner(sampleLiveGame2Doc, NOW, {publicDir: '', projectMeta: new Map()})
    );
    const slotP1Idx = html.indexOf('id="slot-p1"');
    const slotP2Idx = html.indexOf('id="slot-p2"');
    const aiPanelIdx = html.indexOf('class="ai-panel"');
    const slotP1Html = html.slice(slotP1Idx, slotP2Idx);
    const slotP2Html = html.slice(slotP2Idx, aiPanelIdx);
    expect(slotP1Html).toContain('<span>P1 ');
    expect(slotP1Html).toContain('Foul Play');
    expect(slotP1Html).not.toContain('RUNNING');
    expect(slotP2Html).toContain('<span>P2 ');
    expect(slotP2Html).toContain('Eevenator');
    expect(slotP2Html).toContain('RUNNING');
  });

  test('swaps live Game 2 AI panel eval bar with chart to Showdown seats', () => {
    const html = String(
      render.renderLivePanelInner(sampleLiveGame2Doc, NOW, {publicDir: '', projectMeta: new Map()})
    );
    const aiHtml = html.slice(html.indexOf('class="ai-panel"'));
    expect(aiHtml).toContain('Foul Play (P1): 70.0%');
    expect(aiHtml).toContain('Eevenator (P2): 30.0%');
    expect(aiHtml).toContain('data-p1="70.0%"');
    expect(aiHtml).toContain('data-p2="30.0%"');
  });
});

describe('live battle panel elapsed formatting', () => {
  const sampleLiveMatch = {
    heartbeatSeq: 12,
    matchId: 'gen9ou-0000123',
    ladderId: 'gen9ou20261109',
    slot: 'sv' as const,
    format: 'gen9ou',
    game: 2 as const,
    phase: 'battle' as const,
    turn: 14,
    activeSlot: 'p1' as const,
    startedAt: NOW - 222,
    turnStartedAt: NOW - 6,
    turnBudgetSeconds: 150,
    incrementSeconds: 15,
    p1: {
      slug: 'alpha',
      name: 'Alpha',
      version: '1.0',
      bankSeconds: 130,
      ram: 200,
      lastTurnMillis: 45,
      meanTurnMillis: 50,
    },
    p2: {
      slug: 'beta',
      name: 'Beta',
      version: '1.0',
      bankSeconds: 125,
      ram: 250,
      lastTurnMillis: 60,
      meanTurnMillis: 55,
    },
  };

  test('formatElapsedSeconds formats seconds, padded minutes, hours, clamped negatives', () => {
    expect(util.formatElapsedSeconds(-5)).toBe('0s');
    expect(util.formatElapsedSeconds(42.9)).toBe('42s');
    expect(util.formatElapsedSeconds(65)).toBe('1m 05s');
    expect(util.formatElapsedSeconds(222)).toBe('3m 42s');
    expect(util.formatElapsedSeconds(3665)).toBe('1h 1m');
  });

  test('renders LiveMatch.startedAt elapsed duration with localized Started tooltip', () => {
    const html = String(render.renderLivePanelInner({
      updatedAt: NOW - 2,
      stale: false,
      live: sampleLiveMatch,
      recentMatches: [],
    }, NOW, {publicDir: '', projectMeta: new Map(), profileSlugs: new Set()}));
    expect(html).toContain('Elapsed <span id="live-elapsed">3m 42s</span>');
    expect(html).toContain(`data-title-tmpl="Started {0}" data-title-epochs="${NOW - 222}"`);
  });

  test('omits Elapsed indicator when LiveMatch.startedAt is absent', () => {
    const html = String(render.renderLivePanelInner({
      updatedAt: NOW - 2,
      stale: false,
      live: {...sampleLiveMatch, startedAt: undefined},
      recentMatches: [],
    }, NOW, {publicDir: '', projectMeta: new Map(), profileSlugs: new Set()}));
    expect(html).not.toContain('live-elapsed');
    expect(html).not.toContain('Elapsed ');
  });
});

describe('ladder history & matchups top-10 cap', () => {
  let capDir: string;
  let capDb: Database;
  let capH: RenderHarness;
  let lbHtml: string;
  let historySection: string;
  let matchupsSection: string;

  beforeAll(async () => {
    capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-ai-cap-'));
    const capPublic = path.join(capDir, 'public');
    fs.mkdirSync(capPublic, {recursive: true});
    capDb = new Database(':memory:', {now: NOW});
    capDb.syncLadders(undefined, NOW);
    forceLadderActive(capDb, 'gen1ou20261109');
    // Seed 12 distinct active projects (> 10 cap) plus 1 retired version.
    const capProjects = [
      {name: 'Foul Play', slug: 'foul-play'},
      {name: 'Metamon', slug: 'metamon'},
      {name: 'Jaxcalibur', slug: 'jaxcalibur'},
      {name: 'Athena', slug: 'athena'},
      {name: 'Eevenator', slug: 'eevenator'},
      {name: 'CynthiAI', slug: 'cynthiai'},
      {name: 'PokeML', slug: 'pokeml'},
      {name: 'Metagrok', slug: 'metagrok'},
      {name: 'PokeChamp', slug: 'pokechamp'},
      {name: 'Dolly', slug: 'dolly'},
      {name: 'Meloetta', slug: 'meloetta'},
      {name: 'Shanai', slug: 'shanai'},
    ];
    const capYaml = capProjects.map((p, i) => (
      `- name: ${p.name}\n  active: 2026\n  arena:\n    owners:\n` +
      `      dev${i}: dev${i}.${10000 + i}\n`
    )).join('');
    capDb.syncProjectsFromYaml(capYaml, path.join(capDir, 'avatars'), NOW);
    const versionIds: number[] = [];
    for (const p of capProjects) {
      capDb.setAgentLadders(p.slug, ALL_SLOTS, NOW);
      const vid = createVersionAndPassSmoke(capDb, p.slug, '1.0.0', ['gen1ou20261109'], DAY_1);
      versionIds.push(vid);
    }
    let ts = DAY_1 + 300;
    for (let i = 1; i < versionIds.length; i++) {
      playMatch(capDb, 'gen1ou20261109', versionIds[0], versionIds[i], 'W', 'W', ts++);
    }
    // Retire foul-play 1.0.0 and submit 2.0.0 after cooldown so Active/Best/All differ.
    const fpNewAt = DAY_1 + 15 * 86400;
    capDb.db.prepare(
      "UPDATE ladder_entries SET role = 'retired', retired_at = ? " +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run(fpNewAt - 10, 'gen1ou20261109', versionIds[0]);
    const fpNew = createVersionAndPassSmoke(
      capDb, 'foul-play', '2.0.0', ['gen1ou20261109'], fpNewAt
    );

    ts = fpNewAt + 100;
    for (let i = 1; i < versionIds.length; i++) {
      playMatch(capDb, 'gen1ou20261109', fpNew, versionIds[i], 'W', 'W', ts++);
    }
    capDb.db.prepare('UPDATE rating_snapshots SET se = 55 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );
    capDb.db.prepare('UPDATE ladder_entries SET se = 55 WHERE ladder_id = ?').run(
      'gen1ou20261109'
    );

    capH = await startRenderHarness({db: capDb, publicDir: capPublic, now: ts + 60});
    lbHtml = await capH.getText('/arena/ladders/rby/');
    historySection = /<section id="history">([\s\S]*?)<\/section>/.exec(lbHtml)?.[1] ?? '';
    matchupsSection = /<section id="matchups">([\s\S]*?)<\/section>/.exec(lbHtml)?.[1] ?? '';
  });

  afterAll(async () => {
    await capH.close();
    capDb.close();
    fs.rmSync(capDir, {recursive: true, force: true});
  });

  test('caps History chart series to top 10 per version filter', () => {
    for (const mode of ['active', 'best', 'all'] as const) {
      const hPane = new RegExp(`data-mode="${mode}"[^>]*>([\\s\\S]*?)<\\/figure>`)
        .exec(historySection);
      expect(hPane).not.toBeNull();
      expect(hPane![1].match(/<text x="\d+"[^>]*font-size="10\.5"/g) ?? []).toHaveLength(10);
      // Single-bucket versions plot as a dot on multi-bucket charts instead of stretching.
      const expectedPolylines = mode === 'best' ? 10 : mode === 'active' ? 9 : 8;
      expect(hPane![1].match(/<polyline\b/g) ?? []).toHaveLength(expectedPolylines);
    }
  });

  test('sizes History chart right gutter to the longest rendered label', () => {
    const labelXFor = (mode: 'active' | 'all'): number => {
      const pane = new RegExp(`data-mode="${mode}"[^>]*>([\\s\\S]*?)<\\/figure>`)
        .exec(historySection)![1];
      const labelMatch = /<text x="(\d+)"[^>]*font-size="10\.5"/.exec(pane);
      const gridMatch = /<line x1="45" y1="215" x2="(\d+)" y2="215"/.exec(pane);
      expect(labelMatch).not.toBeNull();
      expect(gridMatch).not.toBeNull();
      const labelX = Number(labelMatch![1]);
      expect(Number(gridMatch![1])).toBe(labelX - 7);
      return labelX;
    };
    const activeLabelX = labelXFor('active');
    const allLabelX = labelXFor('all');
    expect(activeLabelX).toBeGreaterThan(640);
    expect(allLabelX).toBeLessThan(activeLabelX);
  });

  test('styles retired History versions distinctly from stitched Best curves', () => {
    const bestHistory = /data-mode="best"[^>]*>([\s\S]*?)<\/figure>/.exec(historySection)![1];
    const allHistory = /data-mode="all"[^>]*>([\s\S]*?)<\/figure>/.exec(historySection)![1];
    expect(bestHistory).toContain('<title>2.0.0</title>');
    expect(allHistory).toContain('fill-opacity="0.65"');
    expect(allHistory).toContain('fill-opacity="0.75"');
    expect(allHistory).toContain('Foul Play 1.0.0');
    expect(allHistory).toContain('Foul Play 2.0.0');
  });

  test('caps Matchups matrix to top 10 per filter with retired entries only in All', () => {
    for (const mode of ['active', 'best', 'all'] as const) {
      const mPane = new RegExp(
        `data-mode="${mode}"[^>]*>[\\s\\S]*?` +
        '<table class="matrix compact">\\s*<thead>\\s*<tr>([\\s\\S]*?)<\\/tr>'
      ).exec(matchupsSection);
      expect(mPane).not.toBeNull();
      // 1 corner header + 10 capped participant columns.
      expect(mPane![1].match(/<th\b/g) ?? []).toHaveLength(11);
    }
    const activeMatchups =
      /data-mode="active"[^>]*>([\s\S]*?)<\/table>/.exec(matchupsSection)![1];
    const allMatchups =
      /data-mode="all"[^>]*>([\s\S]*?)<\/table>/.exec(matchupsSection)![1];
    expect(activeMatchups).not.toContain('Foul Play 1.0.0');
    expect(allMatchups).toContain('Foul Play 1.0.0 (retired)');
    expect(allMatchups).toContain('<tr class="secondary">');
    expect(activeMatchups).toContain('<tr class="provisional">');
  });
});

describe('GPU telemetry display threshold', () => {
  test('hides sub-0.5% Metal GPU values instead of rendering 0% GPU', () => {
    const low = String(render.formatGamePlayerTelemetryNode({
      meanTurnMillis: 40,
      bankSeconds: 120,
      peakRam: 512,
      gpuPercent: 0.4,
    }));
    expect(low).not.toContain('GPU');
    expect(low).not.toContain('0%');

    const visible = String(render.formatGamePlayerTelemetryNode({
      meanTurnMillis: 40,
      bankSeconds: 120,
      peakRam: 512,
      gpuPercent: 0.5,
    }));
    expect(visible).toContain('1% GPU');
  });
});

describe('non-provisional profile peaks and Top-1 reign', () => {
  function setupProfilePeakFixture(tmpDir: string) {
    const tmpPublic = path.join(tmpDir, 'public');
    seedStaticPublicAssets(tmpPublic);
    const db = new Database(':memory:', {now: DAY_1});
    db.syncLadders(undefined, DAY_1);
    syncTestProjects(db, path.join(tmpDir, 'avatars'), DAY_1);
    forceLadderActive(db, 'gen1ou20261109');
    const metamon = db.getAgentBySlug('metamon')!;
    const foulPlay = db.getAgentBySlug('foul-play')!;

    const v1 = db.createSubmission({
      agentId: metamon.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/mm.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: DAY_1 + 10,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: DAY_1 + 20});
    const v2 = db.createSubmission({
      agentId: foulPlay.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: DAY_1 + 10,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: DAY_1 + 20});
    db.setLadderAnchor('gen1ou20261109', 'foul-play', '1.0.0', DAY_1 + 30);

    const recordGame = (k: number, outcome: 'W' | 'L') => {
      db.recordCompletedMatch({
        match: {
          id: `gen1ou-${String(k).padStart(6, '0')}`,
          ladderId: 'gen1ou20261109',
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed: `1,2,3,${k}`,
          category: `${outcome}${outcome}`,
          games: [
            {
              outcome,
              turns: 20,
              endReason: 'normal',
              p1: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 50},
              p2: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 50},
            },
            {
              outcome,
              turns: 20,
              endReason: 'normal',
              p1: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 50},
              p2: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 50},
            },
          ],
          completedAt: DAY_1 + 100 + k * 120,
        },
      });
    };

    return {db, tmpPublic, recordGame};
  }

  test('shows Provisional peak on profile before clearing ranked gate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-peak-prov-'));
    const {db, tmpPublic, recordGame} = setupProfilePeakFixture(tmpDir);
    try {
      for (let k = 1; k <= 3; k++) recordGame(k, 'W');
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        const provHtml = await h.getText('/projects/metamon/');
        expect(provHtml).toContain('>Provisional<');
        expect(provHtml).not.toContain('>Unsettled<');
      } finally {
        await h.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('shows Peak with Top 1 reign on profile once non-provisional', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-peak-ranked-'));
    const {db, tmpPublic, recordGame} = setupProfilePeakFixture(tmpDir);
    try {
      let rankedOnce = false;
      for (let k = 1; k <= 60; k++) {
        recordGame(k, k >= 4 && k % 3 === 0 ? 'L' : 'W');
        const cur = db.getLeaderboardEntries('gen1ou20261109');
        if (cur.every(e => e.rankCurrent !== undefined)) {
          if (rankedOnce) break;
          rankedOnce = true;
        }
      }
      const top = db.getLeaderboardEntries('gen1ou20261109').find(e => e.rankCurrent === 1)!;
      expect(top.rankedAt).toBeDefined();

      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        const rankedHtml = await h.getText(`/projects/${top.agentSlug}/`);
        expect(rankedHtml).not.toContain('>Unsettled<');
        expect(rankedHtml).toContain('<strong>#1</strong>');
        expect(rankedHtml).toContain('<strong>Top 1</strong>');
        expect(rankedHtml).toContain('Official #1 (rank = 1, &gt; 1 ranked)');
      } finally {
        await h.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

describe('Matchmaking observability on /arena/battles/ and /arena/ladders/', () => {
  let mmDir: string;
  let mmPublic: string;
  let mmDb: Database;
  let mmH: RenderHarness;

  beforeAll(async () => {
    mmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mm-render-'));
    mmPublic = path.join(mmDir, 'public');
    fs.mkdirSync(mmPublic, {recursive: true});
    mmDb = new Database(':memory:', {now: NOW});
    mmDb.syncLadders(undefined, NOW);
    forceLadderActive(mmDb, 'gen1ou20261109');
    forceLadderActive(mmDb, 'gen3ou20261109');

    const mmYaml = [
      '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      dev1: dev1.10001\n',
      '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      dev2: dev2.10002\n',
      '- name: Gamma\n  active: 2026\n  arena:\n    owners:\n      dev3: dev3.10003\n',
    ].join('');
    mmDb.syncProjectsFromYaml(mmYaml, path.join(mmDir, 'avatars'), NOW);
    for (const slug of ['alpha', 'beta', 'gamma']) {
      mmDb.setAgentLadders(slug, ALL_SLOTS, NOW);
    }

    const v1 = createVersionAndPassSmoke(
      mmDb, 'alpha', '1.0.0', ['gen1ou20261109', 'gen3ou20261109'], DAY_1
    );
    const v2 = createVersionAndPassSmoke(
      mmDb, 'beta', '2.0.0', ['gen1ou20261109', 'gen3ou20261109'], DAY_1 + 10
    );
    createVersionAndPassSmoke(
      mmDb, 'gamma', '1.1.0', ['gen1ou20261109'], DAY_1 + 20
    );

    playMatch(mmDb, 'gen1ou20261109', v1, v2, 'W', 'L', DAY_1 + 100);
    playMatch(mmDb, 'gen3ou20261109', v1, v2, 'W', 'W', DAY_1 + 110);

    mmH = await startRenderHarness({db: mmDb, publicDir: mmPublic, now: DAY_1 + 200});
    mmH.arenaHandle.setSchedulerSnapshot({
      globalMatchCount: 2,
      lastMatchByLadder: {gen1ou20261109: 1, gen3ou20261109: 2},
      hotVersionIds: [v1, v2],
      unavailableVersionIds: [],
    });
    mmH.arenaHandle.setLiveState({
      stale: false,
      updatedAt: DAY_1 + 200,
      live: {
        heartbeatSeq: 5,
        matchId: 'gen1ou-0000010',
        ladderId: 'gen1ou20261109',
        slot: 'rby',
        format: 'gen1ou',
        game: 1,
        turn: 4,
        activeSlot: 'p1',
        turnStartedAt: DAY_1 + 198,
        turnBudgetSeconds: 140,
        incrementSeconds: 10,
        pick: {
          info: 0.512,
          focus: 1.18,
          repeat: 1.00,
          aging: 1.25,
          residency: 1.05,
          score: 0.793,
          pairMatches: 0,
          seDiffElo: 142,
          variance: 0.67,
        },
        p1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          bankSeconds: 140,
          lastTurnMillis: 120,
          meanTurnMillis: 120,
          ram: 256,
        },
        p2: {
          slug: 'gamma',
          name: 'Gamma',
          version: '1.1.0',
          bankSeconds: 145,
          lastTurnMillis: 110,
          meanTurnMillis: 110,
          ram: 256,
        },
      },
    });
  });

  afterAll(async () => {
    if (mmH) await mmH.close();
    if (mmDb) mmDb.close();
    if (mmDir) fs.rmSync(mmDir, {recursive: true, force: true});
  });

  test('renders live pick breakdown in millinats on /arena/battles/', async () => {
    const html = await mmH.getText('/arena/battles/');
    expect(html).toContain('class="live-pick-reason"');
    expect(html).toContain('I<span class="pf-full">nfo</span> 512.0</span>');
    expect(html).toContain('C<span class="pf-full">ache</span> 1.05</span>');
    expect(html).toContain('<strong>793.0</strong>');
    expect(html).toContain('millinats');
  });

  test('renders collapsed Matchmaking with KaTeX formula on /arena/battles/', async () => {
    const html = await mmH.getText('/arena/battles/');
    expect(html).toContain('<details id="matchmaking-details" class="mm-disclosure">');
    expect(html).not.toContain('id="matchmaking-details" class="mm-disclosure" open');
    expect(html).toContain('<math xmlns="http://www.w3.org/1998/Math/MathML"');
    expect(html).toContain('<details class="mm-formula-box">');
    expect(html).toContain('<summary class="mm-formula-summary">');
    expect(html).toContain('Top-of-ladder focus');
    expect(html).toContain('class="mm-def-note"');
    expect(html.indexOf('class="mm-formula-box"'))
      .toBeLessThan(html.indexOf('class="mm-subnav-bar"'));
  });

  test('renders cross-ladder table with 10-step outcome queue on /arena/battles/', async () => {
    const html = await mmH.getText('/arena/battles/');
    expect(html).toContain('id="mm-cross-tbody"');
    expect(html).toContain('id="mm-queue-tbody"');
    expect(html).toContain('data-wtl="W"');
    expect(html).toContain('data-wtl="T"');
    expect(html).toContain('data-wtl="L"');
    expect(html).toContain('data-mm-step="0"');
    expect(html).toContain('data-mm-step="9"');
    const crossTable = /<table[^>]*id="mm-cross-table"[\s\S]*?<\/table>/.exec(html)?.[0] ?? '';
    expect(crossTable).not.toContain('>Cache<');
    const queueTbody = /<tbody[^>]*id="mm-queue-tbody"[\s\S]*?<\/tbody>/.exec(html)?.[0] ?? '';
    expect(queueTbody).toContain('<span class="muted">1</span>');
    expect(queueTbody).not.toContain('<strong>1</strong>');
    expect(html).toContain('C<span class="pf-full">ache</span></th>');
  });

  test('pre-scopes /arena/battles/?slot=rby matchmaking to the requested ladder', async () => {
    const html = await mmH.getText('/arena/battles/?slot=rby');
    expect(html).toContain('<div id="mm-cross-wrap" class="hide">');
    expect(html).toContain('id="mm-ladder-th" class="hide"');
    expect(html).toContain('id="mm-queue-heading">RBY Queue</div>');
  });

  test('preserves Standings headers with .ladder-bar on /arena/ladders/rby/', async () => {
    const html = await mmH.getText('/arena/ladders/rby/');
    const standings = /<section id="standings">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
    const thTexts = [...standings.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(
      m => m[1].replace(/<[^>]+>/g, '').trim()
    );
    expect(thTexts).toEqual(['#', 'Agent', 'Elo', 'GXE', 'W–T–L', 'Streak', 'LOS']);
    expect(standings).toContain('class="ladder-bar"');
    expect(standings.indexOf('class="ladder-bar"'))
      .toBeLessThan(standings.indexOf('<table'));
  });

  test('renders collapsed Matchmaking tabs on /arena/ladders/rby/', async () => {
    const html = await mmH.getText('/arena/ladders/rby/');
    expect(html).toContain('<section id="matchmaking">');
    expect(html).toContain('<details id="matchmaking-details" class="mm-disclosure">');
    expect(html).toContain('id="mm-pane-queue"');
    expect(html).toContain('id="mm-pane-entrants"');
    expect(html).toContain('id="mm-pane-pairs"');
    expect(html).toContain('id="mm-pairs-pager"');
    expect(html).toContain('data-mm-step="9"');
    expect(html).toContain('θ + 1.5σ');
  });

  test('omits #matchmaking section on upcoming ladders', async () => {
    const svHtml = await mmH.getText('/arena/ladders/sv/');
    expect(svHtml).not.toContain('<section id="matchmaking">');
  });
});

describe('CCRL/TCEC parity features', () => {
  const mkTourEntrant = (
    versionId: number,
    points: number,
    name = `Agent ${versionId}`
  ): db.TournamentEntrantView => ({
    tournamentId: '1',
    versionId,
    agentId: versionId,
    agentSlug: `a${versionId}`,
    agentName: name,
    version: '1.0.0',
    seed: versionId,
    points,
    gameWins: points,
    gameTies: 0,
    gameLosses: 0,
    elo: 1500,
    se: 50,
    submittedAt: 0,
    sonnebornBerger: 0,
  });

  test('renderAiWinChartHtml auto-hides metric switcher when only win% is present', () => {
    const winOnly = render.renderAiWinChartHtml([
      {turn: 1, p1: 0.52, p2: 0.48},
      {turn: 2, p1: 0.61, p2: 0.39},
    ]);
    expect(winOnly).toContain('Win probability');
    expect(winOnly).not.toContain('ai-metric-btn');
    expect(winOnly).not.toContain('data-ai-metric="depth"');
  });

  test('renderAiWinChartHtml renders multi-metric tabs when depth/nodes/nps exist', () => {
    const multi = render.renderAiWinChartHtml([
      {
        turn: 1,
        p1: 0.52,
        p2: 0.48,
        p1Depth: 6,
        p2Depth: 5,
        p1Nodes: 12000,
        p2Nodes: 9500,
        p1Nps: 8400,
        p2Nps: 6200,
      },
      {
        turn: 2,
        p1: 0.61,
        p2: 0.39,
        p1Depth: 8,
        p2Depth: 6,
        p1Nodes: 24000,
        p2Nodes: 15000,
        p1Nps: 9800,
        p2Nps: 7100,
      },
    ]);
    expect(multi).toContain('class="ai-metric-tabs"');
    expect(multi).toContain('data-ai-metric="win"');
    expect(multi).toContain('data-ai-metric="depth"');
    expect(multi).toContain('data-ai-metric="nodes"');
    expect(multi).toContain('data-ai-metric="nps"');
    expect(multi).toContain('class="ai-chart-view" data-metric="win"');
    expect(multi).toContain('class="ai-chart-view hide" data-metric="depth"');
  });

  test('renderAiPanelHtml includes short agent names in strip headers', () => {
    const html = render.renderAiPanelHtml(
      'Foul Play',
      'Eevenator',
      {win: 0.504, depth: 5, seldepth: 12},
      {win: 0.496, nodes: 3790000},
      [{turn: 1, p1: 0.504, p2: 0.496}]
    );
    expect(html).toContain(
      '<span class="ai-slot-head"><span class="ai-slot-tag">P1</span> ' +
      '<span class="ai-slot-name">Foul Play</span></span>'
    );
    expect(html).toContain(
      '<span class="ai-slot-head"><span class="ai-slot-tag">P2</span> ' +
      '<span class="ai-slot-name">Eevenator</span></span>'
    );
  });

  test('renderAiPanelHtml strips trailing diagnostic seat tags from strip headers', () => {
    const diag = render.renderAiPanelHtml(
      '0 ERROR (P1)',
      '0 ERROR (P2)',
      {win: 0.6},
      {win: 0.4},
      [{turn: 1, p1: 0.6, p2: 0.4}]
    );
    expect(diag).toContain(
      '<span class="ai-slot-head"><span class="ai-slot-tag">P1</span> ' +
      '<span class="ai-slot-name">0 ERROR</span></span>'
    );
    expect(diag).toContain(
      '<span class="ai-slot-head"><span class="ai-slot-tag">P2</span> ' +
      '<span class="ai-slot-name">0 ERROR</span></span>'
    );
    expect(diag).not.toContain('0 ERROR (P1)</span>');
  });

  test('renderAiPanelHtml avoids doubled seat suffixes in diagnostic tooltips', () => {
    const html = render.renderAiPanelHtml(
      '0 ERROR (P1)',
      '0 ERROR (P2)',
      {win: 0.6},
      {win: 0.4},
      [{turn: 1, p1: 0.6, p2: 0.4}]
    );
    expect(html).toContain('title="0 ERROR (P1): 60.0% · 0 ERROR (P2): 40.0%"');
    expect(html).toContain('title="0 ERROR estimate of 0 ERROR win%: 60.0%"');
    expect(html).toContain('title="P1 (0 ERROR)"');
    expect(html).toContain('title="P2 (0 ERROR)"');
    expect(html).not.toContain('(P1) (P1)');
    expect(html).not.toContain('(0 ERROR (P1))');
  });

  test('renderAiPanelHtml omits redundant slot names on bare P1/P2 fallbacks', () => {
    const html = render.renderAiPanelHtml(
      'P1',
      'P2',
      {win: 0.55},
      {win: 0.45},
      [{turn: 1, p1: 0.55, p2: 0.45}]
    );
    expect(html).toContain('title="P1: 55.0% · P2: 45.0%"');
    expect(html).toContain('title="P2 estimate of P1 win%: 55.0%"');
    expect(html).not.toContain('title="P1 (P1)"');
    expect(html).not.toContain('title="P2 (P2)"');
  });

  test('parsePackedTeamSets unpacks Showdown packed teams', () => {
    const packed =
      'Incineroar||sitrusberry|intimidate|fakeout,flareblitz,partingshot,knockoff|' +
      'Careful|252,,4,,252,|M|||50|,,,,,Fire]' +
      'Flutter Mane||boosterenergy|protosynthesis|moonblast,shadowball,icywind,protect|' +
      'Timid|,,,252,4,252||||50|,,,,,Fairy';
    const sets = tournaments.parsePackedTeamSets(packed);
    expect(sets).toHaveLength(2);
    expect(sets[0].species).toBe('Incineroar');
    expect(sets[0].item).toBe('Sitrus Berry');
    expect(sets[0].ability).toBe('Intimidate');
    expect(sets[0].teraType).toBe('Fire');
    expect(sets[0].moves).toContain('Fake Out');
  });

  test('computeRoundRobinQualification detects clinched or eliminated entrants', () => {
    const entrants = [
      mkTourEntrant(1, 9.5),
      mkTourEntrant(2, 7.5),
      mkTourEntrant(3, 5.0),
      mkTourEntrant(4, 0.0),
    ];
    const rrPairs: db.TournamentPairRecord[] = [
      {lowVersionId: 1, highVersionId: 2, lowWins: 3, highWins: 0, ties: 1},
      {lowVersionId: 1, highVersionId: 3, lowWins: 3, highWins: 0, ties: 0},
      {lowVersionId: 1, highVersionId: 4, lowWins: 3, highWins: 0, ties: 0},
      {lowVersionId: 2, highVersionId: 3, lowWins: 3, highWins: 0, ties: 0},
      {lowVersionId: 2, highVersionId: 4, lowWins: 4, highWins: 0, ties: 0},
      {lowVersionId: 3, highVersionId: 4, lowWins: 4, highWins: 0, ties: 0},
    ];
    const q = tournaments.computeRoundRobinQualification(entrants, rrPairs, 4);
    expect(q.get(1)!.status).toBe('clinched');
    expect(q.get(2)!.status).toBe('clinched');
    expect(q.get(3)!.status).toBe('eliminated');
    expect(q.get(4)!.status).toBe('eliminated');
  });

  test('computeRoundRobinQualification computes magic clinch number for contenders', () => {
    const tightEntrants = [
      mkTourEntrant(1, 5),
      mkTourEntrant(2, 4),
      mkTourEntrant(3, 3),
      mkTourEntrant(4, 0),
    ];
    const tightPairs: db.TournamentPairRecord[] = [
      {lowVersionId: 1, highVersionId: 2, lowWins: 1, highWins: 1, ties: 0},
      {lowVersionId: 1, highVersionId: 3, lowWins: 2, highWins: 0, ties: 0},
      {lowVersionId: 1, highVersionId: 4, lowWins: 2, highWins: 0, ties: 0},
      {lowVersionId: 2, highVersionId: 3, lowWins: 1, highWins: 1, ties: 0},
      {lowVersionId: 2, highVersionId: 4, lowWins: 2, highWins: 0, ties: 0},
      {lowVersionId: 3, highVersionId: 4, lowWins: 2, highWins: 0, ties: 0},
    ];
    const qt = tournaments.computeRoundRobinQualification(tightEntrants, tightPairs, 4);
    expect(qt.get(1)!.status).toBe('contending');
    expect(qt.get(1)!.neededToClinch).toBeGreaterThan(0);
    expect(qt.get(3)!.status).toBe('contending');
  });

  test('computeSuperfinalSummary computes in-progress clinch target', () => {
    const entrants = [mkTourEntrant(1, 10, 'Alpha'), mkTourEntrant(2, 8, 'Beta')];
    const sfRunning = tournaments.computeSuperfinalSummary(
      entrants,
      [{lowVersionId: 1, highVersionId: 2, lowWins: 30, highWins: 20, ties: 4}],
      'running'
    )!;
    expect(sfRunning.total).toBe(100);
    expect(sfRunning.clinchTarget).toBe(50.5);
    expect(sfRunning.p1.points).toBe(32);
    expect(sfRunning.p1.needed).toBe(18.5);
    expect(sfRunning.clinchedBy).toBeUndefined();
  });

  test('computeSuperfinalSummary detects a clinched finalist', () => {
    const entrants = [mkTourEntrant(1, 10, 'Alpha'), mkTourEntrant(2, 8, 'Beta')];
    const sfClinched = tournaments.computeSuperfinalSummary(
      entrants,
      [{lowVersionId: 1, highVersionId: 2, lowWins: 50, highWins: 20, ties: 2}],
      'running'
    )!;
    expect(sfClinched.clinchedBy).toBe('p1');
    expect(sfClinched.p1.needed).toBe(0);
  });

  test('computeSuperfinalSummary uses configured superfinalPoints target', () => {
    const entrants = [mkTourEntrant(1, 10, 'Alpha'), mkTourEntrant(2, 8, 'Beta')];
    const sf = tournaments.computeSuperfinalSummary(
      entrants,
      [{lowVersionId: 1, highVersionId: 2, lowWins: 12, highWins: 9, ties: 2}],
      'running',
      20
    )!;
    expect(sf.total).toBe(40);
    expect(sf.clinchTarget).toBe(20);
    expect(sf.p1.points).toBe(13);
    expect(sf.p1.needed).toBe(7);
    expect(sf.p2.needed).toBe(10);
    expect(sf.clinchedBy).toBeUndefined();
  });

  test('computeSuperfinalSummary handles First-to-N sudden-death tie', () => {
    const entrants = [mkTourEntrant(1, 10, 'Alpha'), mkTourEntrant(2, 8, 'Beta')];
    const sf = tournaments.computeSuperfinalSummary(
      entrants,
      [{lowVersionId: 1, highVersionId: 2, lowWins: 19, highWins: 19, ties: 2}],
      'running',
      20
    )!;
    expect(sf.played).toBe(40);
    expect(sf.total).toBe(41);
    expect(sf.clinchedBy).toBeUndefined();
    expect(sf.p1.needed).toBe(1);
    expect(sf.p2.needed).toBe(1);
  });

  test('computeSuperfinalSummary detects First-to-N clinch with strict lead', () => {
    const entrants = [mkTourEntrant(1, 10, 'Alpha'), mkTourEntrant(2, 8, 'Beta')];
    const sf = tournaments.computeSuperfinalSummary(
      entrants,
      [{lowVersionId: 1, highVersionId: 2, lowWins: 20, highWins: 14, ties: 0}],
      'running',
      20
    )!;
    expect(sf.total).toBe(40);
    expect(sf.clinchedBy).toBe('p1');
    expect(sf.p1.needed).toBe(0);
    expect(sf.p2.needed).toBe(0);
  });

  test('computeUpcomingTournamentMatches excludes completed or live Berger pairings', () => {
    const entrants = [1, 2, 3, 4].map(id => mkTourEntrant(id, 0, `A${id}`));
    const upcoming = tournaments.computeUpcomingTournamentMatches({
      entrants,
      rrPairs: [{lowVersionId: 1, highVersionId: 4, lowWins: 1, highWins: 0, ties: 0}],
      gamesPerMatchup: 1,
      parallelTables: 2,
      liveTables: [{
        table: 1,
        label: 'Table 1',
        stage: 'Round Robin',
        p1: {
          name: 'A2', slug: 'a2', version: '1.0', bankSeconds: 100,
          thinking: false, incrementSeconds: 10,
        },
        p2: {
          name: 'A3', slug: 'a3', version: '1.0', bankSeconds: 100,
          thinking: false, incrementSeconds: 10,
        },
      }],
      status: 'running',
      avgMatchSeconds: 120,
    });
    // 4 entrants * 3 / 2 = 6 total pairs; 1 played + 1 live = 4 remaining.
    expect(upcoming).toHaveLength(4);
    expect(upcoming[0].code).toBe('RR1');
    expect(upcoming[0].etaSeconds).toBe(60);
    expect(upcoming[1].etaSeconds).toBe(120);
  });

  test('computeTournamentUsageStats aggregates species frequency with common set fields', () => {
    const t1 = 'Incineroar||sitrusberry|intimidate|fakeout,flareblitz||||||50|,,,,,Fire]' +
      'Flutter Mane||boosterenergy|protosynthesis|moonblast,shadowball||||||50|,,,,,Fairy';
    const t2 = 'Incineroar||safetygoggles|intimidate|fakeout,partingshot||||||50|,,,,,Ghost]' +
      'Rillaboom||assaultvest|grassysurge|fakeout,woodhammer||||||50|,,,,,Fire';
    const usage = tournaments.computeTournamentUsageStats([
      {p1Team: t1, p2Team: t2},
      {p1Team: t1, p2Team: t2},
    ]);
    const incin = usage.find(u => u.species === 'Incineroar')!;
    expect(incin.appearances).toBe(4);
    expect(incin.usagePct).toBeCloseTo(100, 1);
    expect(incin.topAbility).toBe('Intimidate');
    expect(incin.topMoves[0]).toBe('Fake Out');
    const fm = usage.find(u => u.species === 'Flutter Mane')!;
    expect(fm.appearances).toBe(2);
    expect(fm.usagePct).toBeCloseTo(50, 1);
    expect(fm.topItem).toBe('Booster Energy');
    expect(fm.topAbility).toBe('Protosynthesis');
    expect(fm.topTera).toBe('Fairy');
    expect(fm.topMoves).toEqual(['Moonblast', 'Shadow Ball']);
  });

  test('buildAgentProfileComparePayload returns correlated diffSe consistent with LOS', () => {
    const t0 = 1_762_800_000;
    const d = new Database(':memory:', {now: t0});
    try {
      d.syncLadders(undefined, t0);
      d.syncProjectsFromYaml(
        '- name: Anchor\n  active: 2026\n  arena: {qualified: true, owners: {anc: anc.1}}\n' +
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alp: alp.2}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bet: bet.3}}\n',
        undefined,
        t0
      );
      const rby = d.getActiveLadderBySlot('rby')!;
      forceLadderActive(d, rby.id);
      const anc = d.getAgentBySlug('anchor')!;
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      for (const s of ['anchor', 'alpha', 'beta']) d.setAgentLadders(s, ['rby'], t0);
      const mkVer = (agentId: number, ver: string) => {
        const sub = d.createSubmission({
          agentId, version: ver, package: 'bundle',
          url: `https://example.com/${agentId}-${ver}.tar.gz`,
          sha256: `${agentId}${ver}`.replace(/\W/g, '').padEnd(64, 'a'),
          ladderIds: [rby.id], now: t0,
        });
        d.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: t0 + 10});
        return sub.id;
      };
      const vAnc = mkVer(anc.id, '1.0');
      const vA = mkVer(alpha.id, '1.0');
      const vB = mkVer(beta.id, '1.0');
      d.db.prepare(
        'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
      ).run(rby.id, vAnc);
      let seq = 0;
      const play = (p1: number, p2: number, g1: 'W' | 'L', g2: 'W' | 'L') => {
        d.recordCompletedMatch({
          match: {
            id: `cmp-${++seq}`, ladderId: rby.id, p1VersionId: p1, p2VersionId: p2,
            seed: `1,2,3,${seq}`, category: `${g1}${g2}`,
            games: [
              {
                outcome: g1, turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: g2, turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt: t0 + 100 + seq,
          },
        });
      };
      // Alpha and Beta play many games against each other and only a few against Anchor, creating
      // strong positive posterior covariance relative to the Anchor gauge.
      play(vA, vAnc, 'W', 'L');
      play(vB, vAnc, 'W', 'L');
      for (let i = 0; i < 12; i++) play(vA, vB, 'W', i % 3 === 0 ? 'L' : 'W');
      const cmp = profile.buildAgentProfileComparePayload({
        db: d,
        agent: alpha,
        ladderKey: 'rby',
        targetVersionId: vB,
        links: {publicDir: '', projectMeta: new Map()},
      })!;
      expect(cmp.diffSe).toBeDefined();
      const uncorrelated = Math.sqrt(cmp.repSe * cmp.repSe + cmp.targetSe * cmp.targetSe);
      expect(cmp.diffSe!).toBeLessThan(uncorrelated);
      const expectedLos = ratings.normalCdf((cmp.repElo - cmp.targetElo) / cmp.diffSe!) * 100;
      expect(cmp.los!).toBeCloseTo(expectedLos, 0);
      expect(cmp.shared).toHaveLength(1);
    } finally {
      d.close();
    }
  });

  test('formatEtaCompact carries 60-minute boundaries into hours', () => {
    expect(tournaments.formatEtaCompact(3590)).toBe('~1h');
    expect(tournaments.formatEtaCompact(7190)).toBe('~2h');
    expect(tournaments.formatEtaCompact(5400)).toBe('~1h 30m');
    expect(tournaments.formatEtaCompact(90_000)).toBe('~1d 1h');
  });

  test('GET /projects/:slug/ renders Precision ETA card with clamped custom CI input', async () => {
    const t0 = 1_760_000_000;
    const d = new Database(':memory:', {now: t0});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-profile-eta-'));
    try {
      d.syncLadders(undefined, t0);
      d.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = d.getActiveLadderBySlot('rby')!;
      forceLadderActive(d, rby.id);
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      d.setAgentLadders('alpha', ['rby'], t0);
      d.setAgentLadders('beta', ['rby'], t0);
      const vA = d.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const vB = d.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      d.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: t0 + 10});
      d.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: t0 + 10});
      d.recordCompletedMatch({
        match: {
          id: 'eta-p-1', ladderId: rby.id, p1VersionId: vA.id, p2VersionId: vB.id,
          seed: '1,2,3,4', category: 'WL',
          games: [
            {
              outcome: 'W', turns: 10, endReason: 'win',
              p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
            },
            {
              outcome: 'L', turns: 10, endReason: 'win',
              p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
            },
          ],
          completedAt: t0 + 100,
        },
      });
      const h = await startRenderHarness({db: d, publicDir: dir, now: t0 + 200});
      try {
        const html = await h.getText('/projects/alpha/');
        expect(html).toContain('Precision ETA');
        expect(html).toContain('precision-ci-input');
        expect(html).toContain('data-curve="');
        expect(html).toContain('max="350"');
        expect(html).toContain('id="cmp-select"');
        expect(html).toMatch(
          /<script defer src="\/assets\/client-profile\.[0-9a-f]{8}\.js"><\/script>/
        );
        const js = bundleClient('client-profile');
        expect(js).toContain('/compare.json?ladder=');
        expect(html).toContain('.h2h-table th .muted');

        const cmpRes = await h.getRaw(
          `/projects/alpha/compare.json?ladder=rby&target=${vB.id}`
        );
        expect(cmpRes.status).toBe(200);
        const cmpJson = await cmpRes.json() as {
          repName: string;
          repVersion: string;
          targetLabel: string;
          targetName: string;
          targetVersion: string;
          shared: unknown[];
        };
        expect(cmpJson.repName).toBe('Alpha');
        expect(cmpJson.repVersion).toBe('1.0');
        expect(cmpJson.targetLabel).toContain('Beta');
        expect(cmpJson.targetName).toBe('Beta');
        expect(cmpJson.targetVersion).toBe('1.0');
        expect(Array.isArray(cmpJson.shared)).toBe(true);

        const badRes = await h.getRaw('/projects/alpha/compare.json?ladder=rby&target=999999');
        expect(badRes.status).toBe(404);
      } finally {
        await h.close();
      }
    } finally {
      d.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('GET /arena/tournaments/:id/ renders Superfinal, Qualification, Usage', async () => {
    const t0 = 1_760_000_000;
    const d = new Database(':memory:', {now: t0});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-tourney-ssr-'));
    try {
      d.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {ga: ga.3}}\n',
        undefined,
        t0
      );
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      const gamma = d.getAgentBySlug('gamma')!;
      d.upsertTournament({
        id: '99',
        name: 'Winter Championship',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: t0 + 86400,
        status: 'scheduled',
      });
      const mkVer = (agentId: number, ch: string) => d.createSubmission({
        agentId, version: '1.0', package: 'oci',
        url: `ghcr.io/pkmn/${ch}:1.0`, sha256: ch.repeat(64),
        ladderIds: [], tournamentIds: ['99'], now: t0 - 7200,
      });
      const vA = mkVer(alpha.id, 'a');
      const vB = mkVer(beta.id, 'b');
      const vG = mkVer(gamma.id, 'c');
      d.db.prepare(
        "UPDATE tournaments SET status = 'running', starts_at = ? WHERE id = '99'"
      ).run(t0 - 3600);
      d.upsertTournamentEntrant({
        tournamentId: '99', agentId: alpha.id, versionId: vA.id, seed: 1, points: 3, gameWins: 3,
      });
      d.upsertTournamentEntrant({
        tournamentId: '99', agentId: beta.id, versionId: vB.id, seed: 2, points: 2, gameWins: 2,
      });
      d.upsertTournamentEntrant({
        tournamentId: '99', agentId: gamma.id, versionId: vG.id, seed: 3, points: 0, gameLosses: 2,
      });
      const packedA = 'Great Tusk|||protosynthesis|knockoff,rapidspin||||||';
      const packedB = 'Dragapult|||infiltrator|dracometeor,uturn||||||';
      d.upsertTournamentGame({
        id: '99-rr-1', tournamentId: '99', stage: 'Round Robin', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id, team: packedA}, p2: {versionId: vB.id, team: packedB},
        status: 'completed', outcome: 'W', completedAt: t0 - 600,
      });
      d.upsertTournamentGame({
        id: '99-sf-1', tournamentId: '99', stage: 'Superfinal', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id, team: packedA}, p2: {versionId: vB.id, team: packedB},
        status: 'completed', outcome: 'W', completedAt: t0 - 300,
      });
      const h = await startRenderHarness({db: d, publicDir: dir, now: t0});
      try {
        const html = await h.getText('/arena/tournaments/99/');
        expect(html).toContain('id="superfinal-banner"');
        expect(html).toContain('st-stage-sf');
        expect(html).toContain('>Qualification<');
        expect(html).toContain('gtab-upcoming');
        expect(html).toContain('gtab-usage');
        expect(html).toContain('id="live-team-sheet"');
        expect(html).toMatch(
          /<script defer src="\/assets\/client-tournament\.[0-9a-f]{8}\.js"><\/script>/
        );
      } finally {
        await h.close();
      }
    } finally {
      d.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('context-aware profile ladder deep links', () => {
  const DL_NOW = 1_760_000_000;
  let tmpDir: string;
  let tmpPublic: string;
  let db: Database;
  let h: RenderHarness;
  let vgcVerAlphaId: number;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-deeplink-'));
    tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    db = new Database(':memory:', {now: DL_NOW});
    db.syncLadders(undefined, DL_NOW - 3600);

    db.syncProjectsFromYaml(
      '- name: Incin\n  active: 2026\n  arena: {qualified: true, owners: {inc: inc.1}}\n' +
      '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bet: bet.2}}\n' +
      '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {gam: gam.3}}\n' +
      '- name: Delta\n  active: 2026\n  arena: {qualified: true, owners: {del: del.4}}\n',
      undefined,
      DL_NOW - 3600
    );

    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    const rby = db.getActiveLadderBySlot('rby')!;
    const vgc = db.getLadder('gen9championsvgc2026regmc')!;
    forceLadderActive(db, rby.id);
    forceLadderActive(db, vgc.id);

    const incin = db.getAgentBySlug('incin')!;
    const beta = db.getAgentBySlug('beta')!;
    const gamma = db.getAgentBySlug('gamma')!;
    const delta = db.getAgentBySlug('delta')!;
    db.setAgentLadders('incin', ['rby', 'vgc'], DL_NOW - 3600);
    db.setAgentLadders('beta', ['rby', 'vgc'], DL_NOW - 3600);
    db.setAgentLadders('gamma', ['vgc'], DL_NOW - 3600);
    db.setAgentLadders('delta', ['vgc'], DL_NOW - 3600);

    const enroll = (
      agentId: number,
      ladderIds: string[],
      ver: string,
      ch: string
    ): number => {
      const sub = db.createSubmission({
        agentId,
        version: ver,
        package: 'bundle',
        url: `https://github.com/pkmn/${ch}.tar.zst`,
        sha256: ch.repeat(64),
        ladderIds,
        now: DL_NOW - 1800,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: DL_NOW - 1700});
      return sub.id;
    };

    const rbyIncin = enroll(incin.id, [rby.id], '1.0.0', 'a');
    const rbyBeta = enroll(beta.id, [rby.id], '1.0.0', 'b');
    vgcVerAlphaId = enroll(incin.id, [vgc.id], '2.0.0', 'c');
    const vgcVerBetaId = enroll(beta.id, [vgc.id], '2.0.0', 'd');
    const vgcGamma = enroll(gamma.id, [vgc.id], '2.0.0', 'e');
    enroll(delta.id, [vgc.id], '2.0.0', 'f');

    const record = (
      id: string,
      ladderId: string,
      p1VersionId: number,
      p2VersionId: number,
      completedAt: number
    ) => {
      db.recordCompletedMatch({
        match: {
          id,
          ladderId,
          p1VersionId,
          p2VersionId,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 20,
              endReason: 'normal',
              p1: {peakRam: 256, bankSeconds: 140, meanTurnMillis: 40},
              p2: {peakRam: 256, bankSeconds: 130, meanTurnMillis: 50},
            },
            {
              outcome: 'W',
              turns: 22,
              endReason: 'normal',
              p1: {peakRam: 256, bankSeconds: 138, meanTurnMillis: 42},
              p2: {peakRam: 256, bankSeconds: 128, meanTurnMillis: 48},
            },
          ],
          completedAt,
        },
      });
    };

    record('rby-m1', rby.id, rbyIncin, rbyBeta, DL_NOW - 200);
    record('vgc-m1', vgc.id, vgcVerAlphaId, vgcVerBetaId, DL_NOW - 150);
    record('vgc-m2', vgc.id, vgcVerAlphaId, vgcGamma, DL_NOW - 120);
    record('vgc-m3', vgc.id, vgcVerBetaId, vgcGamma, DL_NOW - 100);

    db.upsertTournament({
      id: 'vgc-open',
      name: 'VGC Open',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      gamesPerMatchup: 4,
      parallelTables: 1,
      hardware: 'L4',
      startsAt: DL_NOW - 500,
      status: 'completed',
      completedAt: DL_NOW - 50,
    });
    db.upsertTournamentEntrant({
      tournamentId: 'vgc-open',
      agentId: incin.id,
      versionId: vgcVerAlphaId,
      seed: 1,
      points: 4,
      gameWins: 4,
      finalRank: 1,
    });

    h = await startRenderHarness({
      db,
      publicDir: tmpPublic,
      now: DL_NOW,
      liveDoc: {
        updatedAt: DL_NOW,
        stale: false,
        recentMatches: [],
        live: {
          matchId: 'vgc-live-1',
          ladderId: vgc.id,
          format: vgc.format,
          slot: 'vgc',
          game: 1,
          turn: 3,
          activeSlot: 'p1',
          turnStartedAt: DL_NOW - 2,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          heartbeatSeq: 5,
          p1: {
            slug: 'incin',
            name: 'Incin',
            version: '2.0.0',
            bankSeconds: 410,
            lastTurnMillis: 30,
            meanTurnMillis: 30,
            ram: 256,
          },
          p2: {
            slug: 'beta',
            name: 'Beta',
            version: '2.0.0',
            bankSeconds: 415,
            lastTurnMillis: 35,
            meanTurnMillis: 35,
            ram: 256,
          },
        },
      },
    });
  });

  afterAll(async () => {
    await h.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('resolveAgentHref appends version query with ladder hash only to profile URLs', () => {
    const links: render.AgentLinkContext = {
      publicDir: tmpPublic,
      projectMeta: new Map([['Catalog Only', {id: 'catalog-only'}]]),
      profileSlugs: new Set(['incin']),
      ladderHash: 'vgc',
    };
    expect(render.resolveAgentHref(links, 'incin', 'Incin')).toBe('/projects/incin/#vgc');
    expect(render.resolveAgentHref(links, 'incin', 'Incin', 'RBY')).toBe('/projects/incin/#rby');
    expect(render.resolveAgentHref(links, 'incin', 'Incin', undefined, '2.0.0'))
      .toBe('/projects/incin/?v=2.0.0#vgc');
    expect(render.resolveAgentHref(links, 'incin', 'Incin', 'RBY', '1.0.0'))
      .toBe('/projects/incin/?v=1.0.0#rby');
    expect(render.resolveAgentHref(links, 'catalog-only', 'Catalog Only', 'RBY', '1.0.0'))
      .toBe('/projects/#catalog-only');
  });

  test('makeMapHrefResolver appends version query before ladder hash', () => {
    const resolve = fmt.makeMapHrefResolver({
      incin: '/projects/incin/',
      'catalog-only': '/projects/#catalog-only',
    });
    expect(resolve('incin', 'Incin', 'VGC', '2.0.0')).toBe('/projects/incin/?v=2.0.0#vgc');
    expect(resolve('incin', 'Incin', undefined, '2.0.0')).toBe('/projects/incin/?v=2.0.0');
    expect(resolve('incin', 'Incin', 'VGC')).toBe('/projects/incin/#vgc');
    expect(resolve('catalog-only', 'Catalog Only', 'VGC', '1.0.0'))
      .toBe('/projects/#catalog-only');
  });

  test('formatToLadderSlot excludes random doubles from the singles rand slot', () => {
    expect(arena.formatToLadderSlot('gen1ou')).toBe('rby');
    expect(arena.formatToLadderSlot('gen3ou@@@Standard')).toBe('adv');
    expect(arena.formatToLadderSlot('gen9ou')).toBe('sv');
    expect(arena.formatToLadderSlot('gen9randombattle')).toBe('rand');
    expect(arena.formatToLadderSlot('gen9randombattle@@@Max Team Size = 6')).toBe('rand');
    expect(arena.formatToLadderSlot('gen9randomdoublesbattle')).toBeUndefined();
    expect(arena.formatToLadderSlot('gen9championsvgc2026regmc')).toBe('vgc');
    expect(arena.formatToLadderSlot('gen9doublesou')).toBeUndefined();
  });

  test('links VGC ladder standings to specific version on #vgc', async () => {
    const html = await h.getText('/arena/ladders/vgc/');
    const standings = /<section id="standings">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    expect(standings).toContain('href="/projects/incin/?v=2.0.0#vgc"');
    expect(standings).not.toContain('href="/projects/incin/#vgc"');
    expect(html).not.toContain('href="/projects/incin/"');
  });

  test('links /arena/battles/ live slot cards to live version on ladder hash', async () => {
    const html = await h.getText('/arena/battles/');
    const slotP1 = /id="slot-p1"[\s\S]*?id="slot-p2"/.exec(html)?.[0] ?? '';
    expect(slotP1).toContain('href="/projects/incin/?v=2.0.0#vgc"');
  });

  test('links /arena/battles/ rows to match version on ladder hash', async () => {
    const html = await h.getText('/arena/battles/');
    const tbody = /id="battles-tbody"[\s\S]*?<\/tbody>/.exec(html)?.[0] ?? '';
    expect(tbody).toContain('href="/projects/incin/?v=2.0.0#vgc"');
    expect(tbody).toContain('href="/projects/incin/?v=1.0.0#rby"');
  });

  test('links /arena/stats/ agent rows to versions while records stay unversioned', async () => {
    const doc = await h.getJson<{
      agentsByScope: Record<string, Array<{slug: string; version: string; href?: string}>>;
      recordsByScope: Record<string, Array<{slug: string; href?: string}>>;
    }>('/arena/stats.json');
    expect(doc.agentsByScope.vgc.find(a => a.slug === 'incin')?.href)
      .toBe('/projects/incin/?v=2.0.0#vgc');
    expect(doc.agentsByScope.rby.find(a => a.slug === 'incin')?.href)
      .toBe('/projects/incin/?v=1.0.0#rby');
    expect(doc.agentsByScope.all.find(a => a.slug === 'incin' && a.version === '2.0.0')?.href)
      .toBe('/projects/incin/?v=2.0.0#vgc');
    expect(doc.agentsByScope.all.find(a => a.slug === 'incin' && a.version === '1.0.0')?.href)
      .toBe('/projects/incin/?v=1.0.0#rby');
    expect(doc.recordsByScope.vgc.find(r => r.slug === 'incin')?.href)
      .toBe('/projects/incin/#vgc');
    expect(doc.recordsByScope.all.find(r => r.slug === 'incin')?.href)
      .toBe('/projects/incin/');
  });

  test('links VGC tournament pages to entrant version on #vgc', async () => {
    const tourHtml = await h.getText('/arena/tournaments/vgc-open/');
    expect(tourHtml).toContain('href="/projects/incin/?v=2.0.0#vgc"');
  });

  test('links /arena/ tournament winners to winning version on format slot hash', async () => {
    const hubHtml = await h.getText('/arena/');
    const tourSection = /<section id="tournaments">[\s\S]*?<\/section>/.exec(hubHtml)?.[0] ?? '';
    expect(tourSection).toContain('href="/projects/incin/?v=2.0.0#vgc"');
  });

  test('links profile VGC opponents to specific version on #vgc', async () => {
    const vgcPane = await h.getJson<{
      matchupsPaneHtml: string;
      matchesPaneHtml: string;
      clientData: {ladderHash: string};
    }>('/projects/beta/ladders/vgc.json');
    expect(vgcPane.clientData.ladderHash).toBe('vgc');
    expect(vgcPane.matchupsPaneHtml).toContain('href="/projects/incin/?v=2.0.0#vgc"');
    expect(vgcPane.matchesPaneHtml).toContain('href="/projects/incin/?v=2.0.0#vgc"');
  });

  test('links profile compare shared opponents to specific version on #vgc', async () => {
    const cmp = await h.getJson<{shared: Array<{slug: string; href: string}>}>(
      `/projects/beta/compare.json?ladder=vgc&target=${vgcVerAlphaId}`
    );
    expect(cmp.shared.find(s => s.slug === 'gamma')?.href).toBe('/projects/gamma/?v=2.0.0#vgc');
  });

  test('links archived ladders to version on lowercase ladder ID hash', async () => {
    const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
    const d2 = new Database(':memory:', {now: DL_NOW});
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-deeplink-arch-'));
    try {
      d2.syncLadders(undefined, DL_NOW - 200);
      d2.syncProjectsFromYaml(
        '- name: Incin\n  active: 2026\n  arena: {qualified: true, owners: {inc: inc.1}}\n',
        undefined,
        DL_NOW - 200
      );
      const incin = d2.getAgentBySlug('incin')!;
      forceLadderActive(d2, vgc.id);
      d2.setAgentLadders('incin', ['vgc'], DL_NOW - 200);
      const sub = d2.createSubmission({
        agentId: incin.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/incin.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [vgc.id],
        now: DL_NOW - 90,
      });
      d2.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: DL_NOW - 80});
      d2.setLadderStatus(vgc.id, 'archived', DL_NOW - 10);
      const h2 = await startRenderHarness({db: d2, publicDir: dir2, now: DL_NOW});
      try {
        const html = await h2.getText(`/arena/ladders/${vgc.id}/`);
        expect(html).toContain(`href="/projects/incin/?v=1.0.0#${vgc.id.toLowerCase()}"`);
      } finally {
        await h2.close();
      }
    } finally {
      d2.close();
      fs.rmSync(dir2, {recursive: true, force: true});
    }
  });

  const withRotatedSettlingLadder = async (
    fn: (ctx: {
      db: Database;
      h: Awaited<ReturnType<typeof startRenderHarness>>;
      rbyId: string;
      now: number;
    }) => Promise<void>
  ) => {
    const t0 = 1_760_000_000;
    const now = t0 + 86400;
    const d = new Database(':memory:', {now: t0});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-settling-eta-'));
    try {
      d.syncLadders(undefined, t0);
      d.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = d.getActiveLadderBySlot('rby')!;
      forceLadderActive(d, rby.id);
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      d.setAgentLadders('alpha', ['rby'], t0);
      d.setAgentLadders('beta', ['rby'], t0);
      const vA = d.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const vB = d.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      d.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: t0 + 10});
      d.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: t0 + 10});
      for (let i = 0; i < 6; i++) {
        d.recordCompletedMatch({
          match: {
            id: `settle-m-${i}`, ladderId: rby.id, p1VersionId: vA.id, p2VersionId: vB.id,
            seed: '1,2,3,4', category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt: t0 + 1000 + i * 3600,
          },
        });
      }
      d.rotateLadder({
        oldLadderId: rby.id,
        archivedName: 'RBY (Season 1)',
        next: {id: 'gen1ou20261201', name: 'RBY'},
        now: now - 60,
      });

      const h2 = await startRenderHarness({db: d, publicDir: dir, now});
      try {
        await fn({db: d, h: h2, rbyId: rby.id, now});
      } finally {
        await h2.close();
      }
    } finally {
      d.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  };

  test('renders settling ETA on settling ladder views', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId, now}) => {
      const settlingHtml = await h2.getText(`/arena/ladders/${rbyId}/`);
      expect(settlingHtml).toContain('class="ladder-status muted"');
      expect(settlingHtml).toContain('<strong>Settling</strong>');
      expect(settlingHtml).toContain('2 provisional entries remaining');
      expect(settlingHtml).toContain('est. settled');
      expect(settlingHtml).toContain('href="/arena/ladders/rby/"');

      const settlingJson = await h2.getJson<{
        settlingEta?: {provisionalCount: number; matchesRemaining: number; estimatedAt?: number};
      }>(`/arena/ladders/${rbyId}.json`);
      expect(settlingJson.settlingEta?.provisionalCount).toBe(2);
      expect(settlingJson.settlingEta?.matchesRemaining).toBeGreaterThan(0);
      expect(settlingJson.settlingEta?.estimatedAt).toBeGreaterThan(now);
    });
  });

  test('renders sibling upcoming open ETA linked to settling season', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId, now}) => {
      const upcomingHtml = await h2.getText('/arena/ladders/rby/');
      expect(upcomingHtml).toContain('<strong>Upcoming</strong>');
      expect(upcomingHtml).toContain('accepting entries · expected to open after');
      expect(upcomingHtml).not.toContain('min)');
      expect(upcomingHtml).toContain('RBY (Season 1)');

      const upcomingJson = await h2.getJson<{
        expectedOpenAfter?: {
          ladderId: string;
          name: string;
          settlingEta: {estimatedAt?: number};
        };
      }>('/arena/ladders/rby.json');
      expect(upcomingJson.expectedOpenAfter?.ladderId).toBe(rbyId);
      expect(upcomingJson.expectedOpenAfter?.settlingEta.estimatedAt).toBeGreaterThan(now);
    });
  });

  test('renders compact past-season row on /arena hub', async () => {
    await withRotatedSettlingLadder(async ({h: h2}) => {
      const hubHtml = await h2.getText('/arena/');
      expect(hubHtml).toContain('class="season-name-cell"');
      expect(hubHtml).toContain('<strong><tt>Season 1</tt></strong>');
      expect(hubHtml).not.toContain('class="season-meta');
      expect(hubHtml).not.toContain('class="battle-toggle"');
    });
  });

  test('auto-expands settling slot with live pill on /arena hub during live match', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId, now}) => {
      h2.arenaHandle.setLiveState({
        stale: false,
        updatedAt: now,
        live: {
          heartbeatSeq: 1,
          matchId: 'gen1ou-0000101',
          ladderId: rbyId,
          slot: 'rby',
          format: 'gen1ou',
          game: 1,
          turn: 3,
          activeSlot: 'p1',
          turnStartedAt: now - 2,
          turnBudgetSeconds: 60,
          incrementSeconds: 15,
          p1: {
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 256,
          },
          p2: {
            slug: 'beta',
            name: 'Beta',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 256,
          },
        },
      });
      const hubHtml = await h2.getText('/arena/');
      expect(hubHtml).toContain(
        '<tr class="battle-row expanded" data-ladder-id="gen1ou20261201" ' +
          'data-ladder-status="upcoming" data-slot="rby" data-auto-expanded="1" ' +
          'tabindex="0" aria-expanded="true">'
      );
      const subRowOpen =
        '<tr class="season-detail-row" data-season-for="rby" ' +
        `data-ladder-id="${rbyId}" data-ladder-status="settling">`;
      expect(hubHtml).toContain(subRowOpen);
      expect(hubHtml).not.toContain('class="season-detail-row hide" data-season-for="rby"');
      const rowStart = hubHtml.indexOf(subRowOpen);
      const subRow = hubHtml.slice(rowStart, hubHtml.indexOf('</tr>', rowStart));
      expect(subRow).toContain('class="live-pill">\u25cf LIVE</a>');
    });
  });

  test('collapses settling slot on /arena hub once live match moves away', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      const adv = d.getActiveLadderBySlot('adv')!;
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(adv.id);
      const makeLive = (ladderId: string, slot: 'rby' | 'adv', format: string) => ({
        heartbeatSeq: 1,
        matchId: `${format}-0000102`,
        ladderId,
        slot,
        format,
        game: 1 as const,
        turn: 2,
        activeSlot: 'p1' as const,
        turnStartedAt: now - 1,
        turnBudgetSeconds: 60,
        incrementSeconds: 15,
        p1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 256,
        },
        p2: {
          slug: 'beta',
          name: 'Beta',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 256,
        },
      });
      h2.arenaHandle.setLiveState({
        stale: false,
        updatedAt: now,
        live: makeLive(rbyId, 'rby', 'gen1ou'),
      });
      expect(await h2.getText('/arena/')).toContain(
        '<tr class="battle-row expanded" data-ladder-id="gen1ou20261201" ' +
          'data-ladder-status="upcoming" data-slot="rby" data-auto-expanded="1" ' +
          'tabindex="0" aria-expanded="true">'
      );

      h2.arenaHandle.setLiveState({
        stale: false,
        updatedAt: now + 5,
        live: makeLive(adv.id, 'adv', 'gen3ou'),
      });
      const movedHtml = await h2.getText('/arena/');
      expect(movedHtml).toContain(
        '<tr class="battle-row" data-ladder-id="gen1ou20261201" ' +
          'data-ladder-status="upcoming" data-slot="rby" tabindex="0" aria-expanded="false">'
      );
      const hiddenSubRowOpen =
        '<tr class="season-detail-row hide" data-season-for="rby" ' +
        `data-ladder-id="${rbyId}" data-ladder-status="settling">`;
      expect(movedHtml).toContain(hiddenSubRowOpen);
      const hiddenStart = movedHtml.indexOf(hiddenSubRowOpen);
      const subRow = movedHtml.slice(hiddenStart, movedHtml.indexOf('</tr>', hiddenStart));
      expect(subRow).not.toContain('live-pill');
    });
  });

  test('serves summary status SSE without inflating battle viewer count', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId, now}) => {
      h2.arenaHandle.setLiveState({
        stale: false,
        updatedAt: now,
        live: {
          heartbeatSeq: 1,
          matchId: 'gen1ou-0000105',
          ladderId: rbyId,
          slot: 'rby',
          format: 'gen1ou',
          game: 1,
          turn: 4,
          activeSlot: 'p1',
          turnStartedAt: now - 1,
          turnBudgetSeconds: 60,
          incrementSeconds: 15,
          p1: {
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 256,
          },
          p2: {
            slug: 'beta',
            name: 'Beta',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 256,
          },
        },
      });
      const abort = new AbortController();
      const res = await fetch(`${h2.baseUrl}/api/battles/stream?summary=1`, {signal: abort.signal});
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let sseBody = '';
      try {
        while (!sseBody.includes('\n\n')) {
          const {done, value} = await reader.read();
          if (done) break;
          sseBody += decoder.decode(value, {stream: true});
        }
        expect(sseBody).toContain('event: status\n');
        const dataLine = sseBody.split('\n').find(line => line.startsWith('data: '));
        expect(dataLine).toBeDefined();
        const doc = JSON.parse(dataLine!.slice('data: '.length)) as arena.LiveStatusDocument;
        expect(doc.live).toEqual({
          matchId: 'gen1ou-0000105',
          ladderId: rbyId,
          slot: 'rby',
          p1Name: 'Alpha',
          p2Name: 'Beta',
        });
        expect(doc.ladders[rbyId]?.matches).toBeGreaterThan(0);
        expect(h2.arenaHandle.getState().sseViewers.battles).toBe(0);
      } finally {
        abort.abort();
        await reader.cancel().catch(() => {});
      }
    });
  });

  test('exposes settling archive ETA in /arena.json', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId, now}) => {
      const hubJson = await h2.getJson<{
        archivedLadders: Array<{id: string; settlingEta?: {estimatedAt?: number}}>;
      }>('/arena.json');
      expect(
        hubJson.archivedLadders.find(l => l.id === rbyId)?.settlingEta?.estimatedAt
      ).toBeGreaterThan(now);
    });
  });

  test('renders archived ladder status note from first to last battle', async () => {
    const t0 = 1_760_000_000;
    const d = new Database(':memory:', {now: t0});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-archived-note-'));
    try {
      d.syncLadders(undefined, t0);
      d.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = d.getActiveLadderBySlot('rby')!;
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const a = d.getAgentBySlug('alpha')!;
      const b = d.getAgentBySlug('beta')!;
      d.setAgentLadders('alpha', ['rby'], t0);
      d.setAgentLadders('beta', ['rby'], t0);
      const va = d.createSubmission({
        agentId: a.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const vb = d.createSubmission({
        agentId: b.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      d.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: t0 + 10});
      d.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: t0 + 10});
      const firstAt = t0 + 2 * 86400;
      const lastAt = t0 + 12 * 86400;
      for (const [id, ts] of [['m-1', firstAt], ['m-2', lastAt]] as const) {
        d.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: va.id, p2VersionId: vb.id, seed: '1,2,3,4',
            category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt: ts,
          },
        });
      }
      d.db.prepare(
        "UPDATE ladders SET status = 'archived', name = 'RBY Season 1', archived_at = ? " +
        'WHERE id = ?'
      ).run(t0 + 20 * 86400, rby.id);
      const h2 = await startRenderHarness({db: d, publicDir: dir, now: t0 + 21 * 86400});
      try {
        const html = await h2.getText(`/arena/ladders/${rby.id}/`);
        expect(html).toContain('<strong>Archived</strong> — ');
        expect(html).toContain(`data-epoch="${firstAt}"`);
        expect(html).toContain(`data-epoch="${lastAt}"`);
        expect(html).not.toContain(`data-epoch="${t0 + 20 * 86400}"`);
      } finally {
        await h2.close();
      }
    } finally {
      d.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('renders slot-only format nav with Ruleset dropdown on rotated profiles', async () => {
    await withRotatedSettlingLadder(async ({h: h2}) => {
      const profileHtml = await h2.getText('/projects/alpha/');
      const navMatch = /<nav aria-label="Format"><ul>([\s\S]*?)<\/ul><\/nav>/.exec(profileHtml);
      expect(navMatch).not.toBeNull();
      expect(navMatch![1]).toContain('>RBY</label>');
      expect(navMatch![1]).not.toContain('RBY (Season 1)');
      expect(profileHtml).toContain('>Ruleset</label>');
      expect(profileHtml).toContain('id="season-select"');
      expect(profileHtml).toContain('>RBY (Season 1)</option>');
    });
  });

  test('renders settled banner when settling ladder has no provisional entries', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      d.db.prepare(
        'UPDATE ladder_entries SET se = 20, ranked_at = 1760000100 WHERE ladder_id = ?'
      ).run(rbyId);
      const html = await h2.getText(`/arena/ladders/${rbyId}/`);
      expect(html).toContain('<strong>Settled</strong> — all entries ranked · awaiting archive');
      const doc = await h2.getJson<{settled?: boolean}>(`/arena/ladders/${rbyId}.json`);
      expect(doc.settled).toBe(true);
      const upcomingHtml = await h2.getText('/arena/ladders/rby/');
      expect(upcomingHtml).toContain('awaiting archive of');
    });
  });

  test('hides stats/history on upcoming rotated slot pages', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      d.db.prepare(
        'UPDATE ladder_entries SET se = 25, ranked_at = 1760000100 WHERE ladder_id = ?'
      ).run(rbyId);
      const slotHtml = await h2.getText('/arena/ladders/rby/');
      expect(slotHtml).not.toContain('id="stats"');
      expect(slotHtml).toContain('<section id="history" class="hide">');
      const slotDoc = await h2.getJson<{stats?: unknown}>('/arena/ladders/rby.json');
      expect(slotDoc.stats).toBeUndefined();
    });
  });

  test('shows rotated trajectories on the slot page once successor is active', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      d.db.prepare(
        'UPDATE ladder_entries SET se = 25, ranked_at = 1760000100 WHERE ladder_id = ?'
      ).run(rbyId);
      const newRby = d.getCurrentLadders().find(l => l.slot === 'rby')!;
      d.db.prepare(
        "UPDATE ladders SET status = 'active', name = 'RBY (Season 2)' WHERE id = ?"
      ).run(newRby.id);
      const alpha = d.getAgentBySlug('alpha')!;
      const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      // Season 1 ranked snapshot early in the timeline; Season 2 starts mid-timeline.
      d.db.prepare(`
        INSERT OR REPLACE INTO rating_snapshots (
          ladder_id, version_id, bucket_at, elo, se, gxe, rank_current, matches
        ) VALUES (?, ?, ?, 1550, 25, 57, 1, 20)
      `).run(rbyId, alphaVer.versionId, now - 86400);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches, ww, ranked_at
        ) VALUES (?, ?, 'champion', 0, 1580, 25, 60, 20, 12, ?)
      `).run(newRby.id, alphaVer.versionId, now - 1800);
      d.db.prepare(`
        INSERT OR REPLACE INTO rating_snapshots (
          ladder_id, version_id, bucket_at, elo, se, gxe, rank_current, matches
        ) VALUES (?, ?, ?, 1580, 25, 60, 1, 20)
      `).run(newRby.id, alphaVer.versionId, now - 43200);
      const slotHtml = await h2.getText('/arena/ladders/rby/');
      expect(slotHtml).toContain('<section id="history">');
      expect(slotHtml).toContain('id="stats"');
      // Both Season 0 and Season 1 ladder names label the multi-season chart spans.
      expect(slotHtml).toContain('>RBY (Season 1)</text>');
      expect(slotHtml).toContain('>RBY (Season 2)</text>');
      // Format nav strictly shows slot ID (`RBY`), never the season name.
      expect(slotHtml).toContain('<strong>RBY</strong></a>');
      expect(slotHtml).not.toContain('<strong>RBY (Season 2)</strong></a>');
    });
  });

  function seedSvPlayableEntrants(d: db.Database, rbyId: string): void {
    const sv = d.getActiveLadderBySlot('sv')!;
    const alpha = d.getAgentBySlug('alpha')!;
    const beta = d.getAgentBySlug('beta')!;
    const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
    const betaVer = d.getAgentLadderProfileEntries(beta.id, rbyId)[0];
    d.db.prepare(`
      INSERT INTO ladder_entries (
        ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
      ) VALUES (?, ?, 'champion', 0, 1520, 40, 52, 5),
               (?, ?, 'champion', 1, 1500, 40, 50, 5)
    `).run(sv.id, alphaVer.versionId, sv.id, betaVer.versionId);
  }

  test('omits Share column in Matchmaking when no ladders are weighted', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      seedSvPlayableEntrants(d, rbyId);
      const html = await h2.getText('/arena/battles/');
      expect(html).not.toContain('>Share</th>');
    });
  });

  test('renders Share column with muted dashes for unweighted ladders in split', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      seedSvPlayableEntrants(d, rbyId);
      d.setLadderWeights({[rbyId]: 50});
      const splitHtml = await h2.getText('/arena/battles/');
      const splitMm = /<section id="matchmaking">[\s\S]*?<\/section>/.exec(splitHtml)![0];
      expect(splitMm).toContain('>Share</th>');
      expect(splitMm).toContain('<strong>50%</strong>');
      expect(splitMm).toContain('<span class="muted">—</span>');
      expect(splitMm).not.toContain('>auto<');
    });
  });

  test('hides Wait/Aging in Matchmaking when normal pool is 0%', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      seedSvPlayableEntrants(d, rbyId);
      d.setLadderWeights({[rbyId]: 100});
      const battlesHtml = await h2.getText('/arena/battles/');
      const mmHtml = /<section id="matchmaking">[\s\S]*?<\/section>/.exec(battlesHtml)![0];
      expect(mmHtml).not.toContain('>Wait</th>');
      expect(mmHtml).toContain('id="mm-age-th" class="num col-age c-age hide"');
    });
  });

  test('dims paused ladders in Matchmaking when another ladder is weighted 100%', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      seedSvPlayableEntrants(d, rbyId);
      d.setLadderWeights({[rbyId]: 100});
      const battlesHtml = await h2.getText('/arena/battles/');
      const mmHtml = /<section id="matchmaking">[\s\S]*?<\/section>/.exec(battlesHtml)![0];
      expect(mmHtml).not.toContain('(pinned)');
      expect(mmHtml).not.toContain('>RBY (Season 1)<');
      expect(mmHtml).toContain('<strong>RBY</strong>');
      expect(mmHtml).toContain('<strong>100%</strong>');
      expect(mmHtml).toContain('<tr class="secondary">');
    });
  });

  test('renders internal matchmaking queue on a 0%-paused ladder page', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      d.setLadderWeights({[rbyId]: 0});
      const ladderHtml = await h2.getText(`/arena/ladders/${rbyId}/`);
      const mmHtml = /<section id="matchmaking">[\s\S]*?<\/section>/.exec(ladderHtml)![0];
      const mmMarkup = mmHtml.replace(/<script[\s\S]*?<\/script>/g, '');
      expect(mmMarkup).toContain('Next:');
      expect(mmMarkup).toContain('data-mm-step="0"');
      expect(mmMarkup).not.toContain('Share:');
    });
  });

  test('aggregates multi-season slot reigns under All seasons on project profiles', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      const betaVer = d.getAgentLadderProfileEntries(beta.id, rbyId)[0];
      const newRby = d.getCurrentLadders().find(l => l.slot === 'rby')!;
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, rank_current, matches, ww, ranked_at
        ) VALUES (?, ?, 'champion', 0, 1620, 22, 66, 1, 20, 14, ?)
      `).run(newRby.id, alphaVer.versionId, now - 7200);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, rank_current, matches, ll, ranked_at
        ) VALUES (?, ?, 'champion', 1, 1500, 22, 50, 2, 20, 14, ?)
      `).run(newRby.id, betaVer.versionId, now - 7200);
      d.db.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_max_streak_seconds, top1_total_seconds
        ) VALUES (?, ?, 1, 1680, 20, 86400, 172800)
      `).run(rbyId, alpha.id);
      d.db.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_max_streak_seconds, top1_total_seconds
        ) VALUES (?, ?, 1, 1620, 22, 43200, 86400)
      `).run(newRby.id, alpha.id);

      const profileHtml = await h2.getText('/projects/alpha/');
      expect(profileHtml).toContain('>All</option>');
      // Total #1 reign sums 172800s (2.0d) + 86400s (1.0d) = 259200s (3.0d), while longest = 1.0d.
      expect(profileHtml).toContain('3.0d');
      expect(profileHtml).toContain('1.0d');
    });
  });

  test('renders bare ruleset names in hub expanded past rows', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      d.db.prepare("UPDATE ladders SET name = '2026 S1' WHERE id = ?").run(rbyId);
      const hubHtml = await h2.getText('/arena/');
      expect(hubHtml).toContain('<strong><tt>2026 S1</tt></strong>');
      expect(hubHtml).not.toContain('<strong><tt>RBY (2026 S1)</tt></strong>');
      const ladderHtml = await h2.getText(`/arena/ladders/${rbyId}/`);
      expect(ladderHtml).toContain('>Ruleset</label>');
      expect(ladderHtml).toContain('>2026 S1</option>');
    });
  });

  test('emits early slot redirect script on multi-season canonical slot page', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId}) => {
      const slotHtml = await h2.getText('/arena/ladders/rby/');
      const slotHead = slotHtml.slice(0, slotHtml.indexOf('</head>'));
      expect(slotHead).toContain('pkmn-ladder-seasons');
      expect(slotHead).toContain(`"${rbyId}"`);
      expect(slotHead).toContain('back_forward');
      expect(slotHtml).toContain('id="season-select"');
      expect(slotHtml).toContain('data-slot="rby"');
      expect(slotHtml).toContain(`data-ladder-id="${rbyId}" data-status="settling"`);
      expect(slotHtml).toContain(`data-season-id="${rbyId}" data-season-status="settling"`);
    });
  });

  test('omits early slot redirect script on explicit season URL', async () => {
    await withRotatedSettlingLadder(async ({h: h2, rbyId}) => {
      const settlingHtml = await h2.getText(`/arena/ladders/${rbyId}/`);
      const settlingHead = settlingHtml.slice(0, settlingHtml.indexOf('</head>'));
      expect(settlingHead).not.toContain('pkmn-ladder-seasons');
      expect(settlingHtml).toContain('data-season-status="upcoming"');
    });
  });

  test('omits early slot redirect script on single-season slot page', async () => {
    await withRotatedSettlingLadder(async ({h: h2}) => {
      const singleHtml = await h2.getText('/arena/ladders/adv/');
      const singleHead = singleHtml.slice(0, singleHtml.indexOf('</head>'));
      expect(singleHead).not.toContain('pkmn-ladder-seasons');
    });
  });

  test('shows no current reign during provisional season gap while keeping total', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      const betaVer = d.getAgentLadderProfileEntries(beta.id, rbyId)[0];
      const newRby = d.getCurrentLadders().find(l => l.slot === 'rby')!;
      // Alpha held an active #1 reign on the outgoing season before archival.
      d.db.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        ) VALUES (?, ?, 1, 1680, 20, ?, 86400, 86400)
      `).run(rbyId, alpha.id, now - 86400);
      // Archiving closes the outgoing reign clock; activating the successor starts provisional.
      d.setLadderStatus(rbyId, 'archived', now - 3600);
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(newRby.id);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches, ww
        ) VALUES (?, ?, 'champion', 0, 1520, 120, 52, 2, 2)
      `).run(newRby.id, alphaVer.versionId);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches, ll
        ) VALUES (?, ?, 'champion', 1, 1500, 120, 50, 2, 2)
      `).run(newRby.id, betaVer.versionId);

      const profileHtml = await h2.getText('/projects/alpha/');
      // Current reign cell is '—' during the provisional gap; longest & total preserve Season 1.
      expect(profileHtml).toMatch(
        /<strong>Top 1<\/strong><\/td><td class="num"><span class="muted">—<\/span><\/td>/
      );
      expect(profileHtml).toContain('1.0d');
    });
  });

  test('resets live streaks across ruleset boundaries when unplayed in new ruleset', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      const newRby = d.getCurrentLadders().find(l => l.slot === 'rby')!;
      d.db.prepare(`
        UPDATE ladder_entries
        SET current_win_streak = 7, max_win_streak = 7,
            current_unbeaten_streak = 9, max_unbeaten_streak = 9
        WHERE ladder_id = ? AND version_id = ?
      `).run(rbyId, alphaVer.versionId);
      d.db.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_max_streak_seconds, top1_total_seconds
        ) VALUES (?, ?, 1, 1680, 20, 86400, 86400)
      `).run(rbyId, alpha.id);
      d.setLadderStatus(rbyId, 'archived', now - 3600);
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(newRby.id);
      // Alpha is registered on the new ruleset with 0 matches played so far.
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
        ) VALUES (?, ?, 'champion', 0, 1500, 350, 50, 0)
      `).run(newRby.id, alphaVer.versionId);

      const profileHtml = await h2.getText('/projects/alpha/');
      // Live streaks row is all '—', while Longest row keeps 9 unbeaten and 7 wins from Season 1.
      expect(profileHtml).toMatch(
        /<strong>Current<\/strong><\/td>(?:<td class="num"><span class="muted">—<\/span><\/td>){4}/
      );
      expect(profileHtml).toContain(
        `title="Longest unbeaten streak: 9 on ${alphaVer.version}">9</td>`
      );
      expect(profileHtml).toContain(
        `title="Longest win streak: 7 on ${alphaVer.version}">7</td>`
      );
      expect(profileHtml).toContain('1.0d');
    });
  });

  test('shows per-column best version streak tooltips on profile All view', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const v1 = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rbyId);
      d.db.prepare('UPDATE ladder_entries SET ranked_at = ?, se = 20 WHERE version_id = ?')
        .run(v1.submittedAt + 1000, v1.versionId);
      const v2Id = createVersionAndPassSmoke(
        d, 'alpha', '2.0.0', [rbyId], v1.submittedAt + 20 * 86_400
      );
      d.db.prepare(`
        UPDATE ladder_entries
        SET matches = 50, current_unbeaten_streak = 2, max_unbeaten_streak = 20,
            max_winless_streak = 15, max_win_streak = 2, max_loss_streak = 4
        WHERE ladder_id = ? AND version_id = ?
      `).run(rbyId, v1.versionId);
      d.db.prepare(`
        INSERT OR REPLACE INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches,
          current_unbeaten_streak, max_unbeaten_streak,
          max_winless_streak, current_win_streak, max_win_streak, max_loss_streak
        ) VALUES (?, ?, 'challenger', 0, 1750, 36, 67, 43, 43, 43, 6, 1, 3, 1)
      `).run(rbyId, v2Id);

      const profileHtml = await h2.getText('/projects/alpha/');
      expect(profileHtml).toContain('title="Current unbeaten streak: 43 on 2.0.0"');
      expect(profileHtml).toContain('title="Longest unbeaten streak: 43 on 2.0.0"');
      expect(profileHtml).toContain(`title="Longest winless streak: 15 on ${v1.version}"`);
      expect(profileHtml).toContain('title="Longest win streak: 3 on 2.0.0"');
      expect(profileHtml).toContain(`title="Longest loss streak: 4 on ${v1.version}"`);
    });
  });

  test('renders opposite live streaks independently across distinct versions', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const v1 = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rbyId);
      d.db.prepare('UPDATE ladder_entries SET ranked_at = ?, se = 20 WHERE version_id = ?')
        .run(v1.submittedAt + 1000, v1.versionId);
      const v2Id = createVersionAndPassSmoke(
        d, 'alpha', '2.0.0', [rbyId], v1.submittedAt + 20 * 86_400
      );
      d.db.prepare(`
        UPDATE ladder_entries
        SET matches = 10, current_unbeaten_streak = 0, max_unbeaten_streak = 2,
            current_winless_streak = 5, max_winless_streak = 5,
            current_win_streak = 0, max_win_streak = 2, current_loss_streak = 5, max_loss_streak = 5
        WHERE ladder_id = ? AND version_id = ?
      `).run(rbyId, v1.versionId);
      d.db.prepare(`
        INSERT OR REPLACE INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches,
          current_unbeaten_streak, max_unbeaten_streak,
          current_winless_streak, max_winless_streak,
          current_win_streak, max_win_streak, current_loss_streak, max_loss_streak
        ) VALUES (?, ?, 'challenger', 0, 1750, 36, 67, 4, 4, 4, 0, 0, 4, 4, 0, 0)
      `).run(rbyId, v2Id);

      const profileHtml = await h2.getText('/projects/alpha/');
      expect(profileHtml).toContain(
        'title="Current unbeaten streak: 4 on 2.0.0"><span class="yes">4</span></td>'
      );
      expect(profileHtml).toContain(
        `title="Current winless streak: 5 on ${v1.version}"><span class="no">5</span></td>`
      );
      expect(profileHtml).toContain(
        'title="Current win streak: 4 on 2.0.0"><span class="yes">4</span></td>'
      );
      expect(profileHtml).toContain(
        `title="Current loss streak: 5 on ${v1.version}"><span class="no">5</span></td>`
      );
      const streaksBody = /<tbody id="streaks-tbody">([\s\S]*?)<\/tbody>/.exec(profileHtml)?.[1];
      expect(streaksBody).toContain('<tr><td><strong>Current</strong></td>');
      expect(streaksBody).toContain('<tr><td><strong>Longest</strong></td>');
      expect(streaksBody).not.toContain('consecutive wins');
      expect(streaksBody).not.toContain('consecutive tie');
    });
  });

  test('exposes current streak owner versions in /projects/:slug.json', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const v1 = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rbyId);
      d.db.prepare('UPDATE ladder_entries SET ranked_at = ?, se = 20 WHERE version_id = ?')
        .run(v1.submittedAt + 1000, v1.versionId);
      const v2Id = createVersionAndPassSmoke(
        d, 'alpha', '2.0.0', [rbyId], v1.submittedAt + 20 * 86_400
      );
      d.db.prepare(`
        UPDATE ladder_entries
        SET matches = 10, current_unbeaten_streak = 0, current_winless_streak = 5,
            current_win_streak = 0, current_loss_streak = 5
        WHERE ladder_id = ? AND version_id = ?
      `).run(rbyId, v1.versionId);
      d.db.prepare(`
        INSERT OR REPLACE INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches,
          current_unbeaten_streak, current_winless_streak, current_win_streak, current_loss_streak
        ) VALUES (?, ?, 'challenger', 0, 1750, 36, 67, 4, 4, 0, 4, 0)
      `).run(rbyId, v2Id);
      const doc = await h2.getJson<{
        ladders: Array<{
          id: string;
          stats?: {
            currentWinVersion?: string;
            currentLossVersion?: string;
            currentUnbeatenVersion?: string;
            currentWinlessVersion?: string;
          };
        }>;
      }>('/projects/alpha.json');
      const rby = doc.ladders.find(l => l.id === rbyId)!;
      expect(rby.stats).toMatchObject({
        currentWinVersion: '2.0.0',
        currentUnbeatenVersion: '2.0.0',
        currentLossVersion: v1.version,
        currentWinlessVersion: v1.version,
      });
    });
  });

  test('scopes live precision projections to active ruleset rows only', async () => {
    await withRotatedSettlingLadder(async ({db: d, h: h2, rbyId, now}) => {
      const alpha = d.getAgentBySlug('alpha')!;
      const beta = d.getAgentBySlug('beta')!;
      const alphaVer = d.getAgentLadderProfileEntries(alpha.id, rbyId)[0];
      const betaVer = d.getAgentLadderProfileEntries(beta.id, rbyId)[0];
      const newRby = d.getCurrentLadders().find(l => l.slot === 'rby')!;
      d.setLadderStatus(rbyId, 'archived', now - 3600);
      d.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(newRby.id);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches, ww
        ) VALUES (?, ?, 'champion', 0, 1520, 120, 52, 2, 2)
      `).run(newRby.id, alphaVer.versionId);
      d.db.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches, ll
        ) VALUES (?, ?, 'champion', 1, 1500, 120, 50, 2, 2)
      `).run(newRby.id, betaVer.versionId);

      const profileHtml = await h2.getText('/projects/alpha/');
      const precisionGrids = profileHtml.match(/class="battle-detail-grid precision-grid"/g) ?? [];
      expect(precisionGrids).toHaveLength(1);
    });
  });

  test('renders neutral guard-tag badges for guarded matchmaking pairs', () => {
    const basePair: ratings.ScoredPair = {
      agentI: 0,
      agentJ: 1,
      info: 7.0,
      focus: 1.5,
      repeat: 0.3,
      residency: 1.0,
      score: 0,
      pairMatches: 20,
      seDiffElo: 30,
      variance: 0.42,
      guarded: true,
      guardReason: 'ranked',
    };
    const rankedHtml = String(matchmakingUi.renderPairRow({
      rankNum: 1,
      agentA: {name: 'Alpha', version: '1.0'},
      agentB: {name: 'Beta', version: '1.0'},
      diffElo: 50,
      pair: basePair,
    }));
    const coldHtml = String(matchmakingUi.renderPairRow({
      rankNum: 2,
      agentA: {name: 'Gamma', version: '1.0'},
      agentB: {name: 'Beta', version: '1.0'},
      diffElo: 120,
      pair: {...basePair, pairMatches: 0, guardReason: 'newcomer'},
    }));
    expect(rankedHtml).toContain('class="guard-tag"');
    expect(rankedHtml).toContain('>ranked</span>');
    expect(rankedHtml).not.toContain('class="warn">ranked');
    expect(coldHtml).toContain('class="guard-tag"');
    expect(coldHtml).toContain('>unplayed</span>');
    expect(coldHtml).not.toContain('>0m<');
  });
});

describe('isomorphic UI bundles and battle components', () => {
  test('bundles every static/ui/client-*.ts entrypoint cleanly', () => {
    const uiDir = root('static', 'ui');
    const entries = fs.readdirSync(uiDir)
      .filter(f => f.startsWith('client-') && f.endsWith('.ts'))
      .map(f => f.slice(0, -'.ts'.length))
      .sort();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const js = bundleClient(entry);
      expect(js.length).toBeGreaterThan(50);
      expect(js).not.toMatch(/<\/script/i);
      expect(js).not.toContain('<!--');
      expect(() => new vm.Script(js)).not.toThrow();
    }
  });

  test('escapeInlineScript neutralizes closing script tags', () => {
    const escaped = escapeInlineScript('const a = "</script>"; const b = "</SCRIPT>";');
    expect(escaped).not.toMatch(/<\/script/i);
    expect(() => new vm.Script(escaped)).not.toThrow();
  });

  test('escapeInlineScript neutralizes HTML comment openers', () => {
    const escaped = escapeInlineScript('const c = "<!--comment";');
    expect(escaped).not.toContain('<!--');
    expect(() => new vm.Script(escaped)).not.toThrow();
  });

  test('buildClientAssets retains prior hashed JS assets for 14 days before pruning', () => {
    const tmpPub = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-assets-retain-'));
    try {
      const assetsDir = path.join(tmpPub, 'assets');
      fs.mkdirSync(assetsDir, {recursive: true});
      const nowMillis = Date.UTC(2026, 6, 20);
      const freshOld = path.join(assetsDir, 'client-hub.1111aaaa.js');
      const expiredOld = path.join(assetsDir, 'client-hub.2222bbbb.js');
      fs.writeFileSync(freshOld, '/* recent */');
      fs.writeFileSync(expiredOld, '/* expired */');
      const freshTime = new Date(nowMillis - 3 * 86_400 * 1000);
      const expiredTime = new Date(nowMillis - 15 * 86_400 * 1000);
      fs.utimesSync(freshOld, freshTime, freshTime);
      fs.utimesSync(expiredOld, expiredTime, expiredTime);

      buildClientAssets(tmpPub, nowMillis);
      expect(fs.existsSync(freshOld)).toBe(true);
      expect(fs.existsSync(expiredOld)).toBe(false);
    } finally {
      fs.rmSync(tmpPub, {recursive: true, force: true});
    }
  });

  test('renderer.render preserves explicit page.head alongside default canonical meta', () => {
    const html = renderer.render({
      title: 'Test Page',
      path: '/test-head/',
      content: '<p>Hello</p>',
      canonical: undefined,
      description: undefined,
      head: '<meta name="x-test-head" content="kept">',
    });
    expect(html).toContain('<meta name="x-test-head" content="kept">');
    expect(html).toContain('<link rel="canonical" href="https://pkmn.ai/test-head/">');
    expect(html).toContain('<meta name="description"');
  });

  test('renders BattleGameHeader consistently without any swap icon', () => {
    const html = battlesUi.BattleGameHeader({
      ladder: {name: 'RBY', href: '/arena/ladders/rby/'},
      matchId: 'gen1ou20261109-42',
      game: 2,
      totalGames: 2,
      step: ', Turn 14',
      seats: {
        p1: {name: 'Metamon', version: '1.0.0'},
        p2: {name: 'Foul Play', version: '2.0.0'},
      },
    }).toString();
    expect(html).toContain('<strong>Game 2 / 2</strong>');
    expect(html).toContain(', Turn 14');
    expect(html).toContain('(P1 Metamon');
    expect(html).toContain('vs P2 Foul Play');
    expect(html).not.toContain('battle-detail-swap');
    expect(html).not.toContain('\u21c4');
  });

  test('renders BattleGameCard with uppercase P1/P2 seats without any swap icon', () => {
    const html = battlesUi.BattleGameCard({
      title: 'Game 2',
      outcome: 'L',
      turns: 31,
      endReason: 'normal',
      winnerLabels: {
        p1: {name: 'Foul Play', version: '2.0.0'},
        p2: {name: 'Metamon', version: '1.0.0'},
      },
      p1: {
        label: {name: 'Metamon', version: '1.0.0'},
        won: true,
        telemetry: {meanTurnMillis: 24, bankSeconds: 12.5, peakRam: 256},
      },
      p2: {
        label: {name: 'Foul Play', version: '2.0.0'},
        won: false,
        telemetry: {meanTurnMillis: 31, bankSeconds: 18.2, peakRam: 512},
      },
    }).toString();
    expect(html).toContain('<span>Game 2</span>');
    expect(html).toContain('<span>P1 <strong>Metamon</strong>');
    expect(html).toContain('<span>P2 Foul Play');
    expect(html).toContain('· 31 turns');
    expect(html).not.toContain('battle-detail-swap');
    expect(html).not.toContain('\u21c4');
  });

  test('renderPickFactors omits Aging when pick has a ladderWeight', () => {
    const html = String(fmt.renderPickFactors({
      info: 0.012,
      focus: 1.4,
      repeat: 0.9,
      aging: 1.0,
      residency: 1.0,
      score: 0.01512,
      pairMatches: 2,
      seDiffElo: 80,
      variance: 0.25,
      ladderWeight: 50,
    }, {showAging: true}));
    expect(html).not.toContain('c-age');
    expect(html).toContain('c-info');
  });

  const sampleBattleEntry: arena.BattleHistoryEntry = {
    id: 'gen9championsvgc2026regmd-0000207',
    ladderId: 'gen9championsvgc2026regmd',
    slot: 'vgc',
    format: 'gen9championsvgc2026regmd',
    seed: '1,2,3,4',
    ladderName: 'VGC (Reg M-D)',
    ladderHref: '/arena/ladders/vgc/',
    teamMode: 'pools',
    bestOf: 1,
    ladderStatus: 'active',
    outcome: 'W',
    category: 'WW',
    completedAt: NOW - 240,
    durationSeconds: 185,
    p1: {
      slug: 'loxias',
      name: 'Loxias',
      version: '0.1.1-vgc',
      eloBefore: 1560,
      eloAfter: 1562,
      initMillis: 14563,
      meanTurnMillis: 261,
      peakRam: 3299,
      cpuCores: 0.9,
      gpuPercent: 15,
    },
    p2: {
      slug: 'mocca',
      name: 'Mocca',
      version: '0.1.2-md',
      eloBefore: 1504,
      eloAfter: 1500,
      initMillis: 12318,
      meanTurnMillis: 195,
      peakRam: 2517,
      cpuCores: 1.1,
      gpuPercent: 8,
    },
    games: [
      {
        gameNumber: 1,
        seed: '1,2,3,4',
        outcome: 'W',
        turns: 9,
        endReason: 'normal',
        p1: {initMillis: 14500, meanTurnMillis: 250, bankSeconds: 400, peakRam: 3200},
        p2: {initMillis: 12300, meanTurnMillis: 190, bankSeconds: 405, peakRam: 2500},
      },
      {
        gameNumber: 2,
        seed: '1,2,3,4',
        outcome: 'W',
        turns: 11,
        endReason: 'normal',
        p1: {initMillis: 14626, meanTurnMillis: 272, bankSeconds: 392, peakRam: 3299},
        p2: {initMillis: 12336, meanTurnMillis: 200, bankSeconds: 398, peakRam: 2517},
      },
    ],
  };

  test('renderBattleHistoryRowPair emits responsive slot label alongside full match ID', () => {
    const html = String(battlesUi.renderBattleHistoryRowPair({
      match: sampleBattleEntry,
      nowSeconds: NOW,
      ladderMeta: {vgc: {name: 'VGC (Reg M-D)', href: '/arena/ladders/vgc/', key: 'vgc'}},
      resolveHref: slug => `/projects/${slug}/`,
    }));
    expect(html).toContain('<code class="battle-id-full">gen9championsvgc2026regmd-0000207</code>');
    expect(html).toContain('<tt class="battle-id-short">VGC</tt>');
    expect(html).not.toContain('title="gen9championsvgc2026regmd-0000207"');
    expect(html).not.toContain('class="agent-ver"');
    expect(html).toContain(
      '<span class="battle-detail-id"><code>gen9championsvgc2026regmd-0000207</code> · </span>'
    );
  });

  test('renderProfileMatchRowPair emits compact match number for narrow viewports', () => {
    const html = String(profileUi.renderProfileMatchRowPair({
      match: sampleBattleEntry,
      agentSlug: 'loxias',
      ladderHash: 'vgc',
      resolveHref: slug => `/projects/${slug}/`,
      nowSeconds: NOW,
    }));
    expect(html).toContain('<code class="battle-id-full">gen9championsvgc2026regmd-0000207</code>');
    expect(html).toContain('<code class="battle-id-short">#207</code>');
    expect(html).not.toContain('title="gen9championsvgc2026regmd-0000207"');
    expect(html).not.toContain('class="agent-ver"');
  });

  const makeVersionEntry = (
    ladderId: string,
    versionId: number,
    version: string,
    role: db.AgentLadderProfileEntry['role'],
    meanRam: number
  ): db.AgentLadderProfileEntry => ({
    ladderId,
    versionId,
    version,
    package: 'bundle',
    role,
    isAnchor: false,
    elo: 1562,
    se: 49,
    gxe: 53.8,
    matches: 26,
    ww: 7,
    wt: 0,
    split: 14,
    tl: 0,
    ll: 5,
    currentWinStreak: 0,
    currentLossStreak: 0,
    maxWinStreak: 3,
    maxLossStreak: 2,
    currentUnbeatenStreak: 0,
    currentWinlessStreak: 0,
    maxUnbeatenStreak: 4,
    maxWinlessStreak: 3,
    crashes: 0,
    timeouts: 0,
    ooms: 0,
    invalidChoices: 0,
    invalidCantMove: 0,
    invalidCantSwitch: 0,
    invalidTarget: 0,
    invalidOther: 0,
    unavailableChoices: 0,
    meanInitMillis: 14563,
    meanTeamPreviewMillis: 676,
    meanTurnMillis: 261,
    meanRam,
    peakRam: meanRam + 201,
    meanCpuCores: 0.9,
    cpuMatches: 26,
    meanGpuPercent: 15,
    gpuMatches: 26,
    top1MaxStreakSeconds: 0,
    top1TotalSeconds: 0,
    top10MaxStreakSeconds: 0,
    top10TotalSeconds: 0,
    top100MaxStreakSeconds: 0,
    top100TotalSeconds: 0,
    startedAt: DAY_1,
    submittedAt: DAY_1,
  });

  const renderSampleVersions = (meanRams: [number, number]) => String(
    profileViews.renderVersionsPane({
      agentName: 'Loxias',
      ladderKey: 'vgc',
      isDefault: true,
      entriesDesc: [
        makeVersionEntry('gen9championsvgc2026regmd', 2, '0.1.1-vgc', 'champion', meanRams[0]),
        makeVersionEntry('gen9championsvgc2026regmc', 1, '0.0.1-vgc', 'retired', meanRams[1]),
      ],
      snapshots: [],
      projections: new Map(),
      nowSec: NOW,
      seasonMeta: new Map([
        ['gen9championsvgc2026regmd', {name: 'Reg M-D', createdAt: DAY_2}],
        ['gen9championsvgc2026regmc', {name: 'Reg M-C', createdAt: DAY_1, archivedAt: DAY_2}],
      ]),
    })
  );

  test('renderVersionsPane formats timings compactly with exact millisecond tooltips', () => {
    const html = renderSampleVersions([3299, 806]);
    expect(html).toContain('<table class="versions-table">');
    expect(html).toContain('(Reg M-D)');
    expect(html).toContain('(Reg M-C)');
    expect(html).toContain('<td class="num" title="14,563 ms">14.6s</td>');
    expect(html).toContain('<td class="num">676ms</td>');
    expect(html).toContain('<td class="num">261ms</td>');
  });

  test('renderVersionsPane formats RAM in GiB above 1024 MiB with MiB tooltips', () => {
    const html = renderSampleVersions([3299, 1000]);
    expect(html).toContain(
      '<td class="num" title="Mean: 3,299 MiB · Peak: 3,500 MiB">3.2 GiB</td>'
    );
    expect(html).toContain('<td class="num" title="Peak: 1,201 MiB">1,000 MiB</td>');
  });
});

describe('dynamic rating badges (/projects/:slug/badge.{svg,png})', () => {
  const sampleData: badges.AgentData = {
    slug: '0-error',
    name: '0 ERROR',
    status: 'qualified',
    ladders: [
      {
        ladderId: 'gen1ou20261109',
        slot: 'rby',
        label: 'RBY',
        version: '1.2.0',
        elo: 1788,
        ci95: 46,
        matches: 139,
        ranked: true,
        rank: 1,
        isAnchor: false,
        status: 'active',
      },
      {
        ladderId: 'gen9championsvgc2026regmc20261109',
        slot: 'vgc',
        label: 'VGC',
        version: '1.0.0',
        elo: 1451,
        ci95: 205,
        matches: 5,
        ranked: false,
        isAnchor: false,
        status: 'active',
      },
    ],
  };

  test('resolveOptions defaults to light card when query is empty', () => {
    expect(badges.resolveOptions(new URLSearchParams(), sampleData)).toEqual({
      style: 'card',
      theme: 'light',
    });
  });

  test('resolveOptions selects pill style when ladder is specified', () => {
    expect(badges.resolveOptions(new URLSearchParams('ladder=rby&theme=dark'), sampleData))
      .toEqual({style: 'pill', ladder: 'rby', theme: 'dark'});
  });

  test('resolveOptions selects first active slot when style=pill omits ladder', () => {
    expect(badges.resolveOptions(new URLSearchParams('style=pill'), sampleData)).toEqual({
      style: 'pill',
      ladder: 'rby',
      theme: 'light',
    });
  });

  test('renderSvg shrinks card width to fit 1-2 ladders without logo monogram', () => {
    const expectedW = badges.computeCardWidth(sampleData);
    expect(expectedW).toBeLessThan(480);
    expect(expectedW).toBeGreaterThan(280);
    const singleW = badges.computeCardWidth({
      ...sampleData,
      ladders: [sampleData.ladders[0]],
    });
    expect(singleW).toBeLessThan(expectedW);

    const cardLight = badges.renderSvg(sampleData, {style: 'card', theme: 'light'});
    expect(cardLight).toContain('<svg ');
    expect(cardLight).toContain(`width="${expectedW}"`);
    expect(cardLight).toContain('0 ERROR');
    expect(cardLight).not.toContain('T#1');
    expect(cardLight).not.toContain('<image ');
    expect(cardLight).toContain('RBY');
    expect(cardLight).toContain('#1');
    expect(cardLight).toContain('1788');
    expect(cardLight).toContain('Prov.');
  });

  test('selectBestLadderStats prefers highest ranked entry over provisional challenger', () => {
    const base = {
      ladderId: 'gen9ou20261109',
      slot: 'sv' as const,
      teamMode: 'harvested' as const,
      bestOf: 1,
      ladderName: 'SV',
      ladderStatus: 'active' as const,
      isAnchor: false,
      ww: 10,
      wt: 0,
      split: 0,
      tl: 0,
      ll: 5,
    };
    const stats = badges.selectBestLadderStats([
      {
        ...base,
        versionId: 2,
        version: 'P3-S3',
        role: 'challenger',
        elo: 1825,
        se: 74,
        matches: 8,
        rankCurrent: undefined,
        rankedAt: undefined,
      },
      {
        ...base,
        versionId: 1,
        version: 'v3',
        role: 'champion',
        elo: 1618,
        se: 18,
        matches: 110,
        rankCurrent: 2,
        rankedAt: NOW - 3600,
      },
    ]);
    expect(stats).toHaveLength(1);
    expect(stats[0].version).toBe('v3');
    expect(stats[0].ranked).toBe(true);
    expect(stats[0].rank).toBe(2);
    expect(stats[0].elo).toBe(1618);
  });

  test('selectBestLadderStats prefers settling season over unplayed upcoming successor', () => {
    const stats = badges.selectBestLadderStats([
      {
        ladderId: 'gen9championsvgc2026regmd',
        slot: 'vgc',
        teamMode: 'pools',
        bestOf: 1,
        ladderName: 'Reg M-D',
        ladderStatus: 'upcoming',
        versionId: 2,
        version: '2.0.0',
        role: 'champion',
        isAnchor: false,
        elo: 1500,
        se: 350,
        matches: 0,
        ww: 0,
        wt: 0,
        split: 0,
        tl: 0,
        ll: 0,
        rankCurrent: undefined,
        rankedAt: undefined,
      },
      {
        ladderId: 'gen9championsvgc2026regmc',
        slot: 'vgc',
        teamMode: 'pools',
        bestOf: 1,
        ladderName: 'Reg M-C',
        ladderStatus: 'settling',
        versionId: 1,
        version: '1.0.0',
        role: 'champion',
        isAnchor: false,
        elo: 1458,
        se: 28,
        matches: 142,
        ww: 60,
        wt: 0,
        split: 10,
        tl: 0,
        ll: 72,
        rankCurrent: 5,
        rankedAt: NOW - 3600,
      },
    ]);
    expect(stats).toHaveLength(1);
    expect(stats[0].ladderId).toBe('gen9championsvgc2026regmc');
    expect(stats[0].rank).toBe(5);
    expect(stats[0].elo).toBe(1458);
  });

  test('applySvgColorScheme unwraps dark prefers-color-scheme media rules', () => {
    const svg =
      '<svg><style>.a{fill:#000}' +
      '@media (prefers-color-scheme: dark){.a{fill:#fff}}</style></svg>';
    expect(util.hasSvgColorScheme(svg)).toBe(true);
    expect(badges.applySvgColorScheme(svg, 'dark')).toBe(
      '<svg><style>.a{fill:#000}.a{fill:#fff}</style></svg>'
    );
    expect(badges.applySvgColorScheme(svg, 'light')).toBe(
      '<svg><style>.a{fill:#000}</style></svg>'
    );
  });

  test('applySvgColorScheme unwraps light prefers-color-scheme media rules', () => {
    const svg =
      '<svg><style>.a{fill:#fff}' +
      '@media screen and (prefers-color-scheme: light){.a{fill:#000}}</style></svg>';
    expect(util.hasSvgColorScheme(svg)).toBe(true);
    expect(util.applySvgColorScheme(svg, 'light')).toBe(
      '<svg><style>.a{fill:#fff}.a{fill:#000}</style></svg>'
    );
    expect(util.applySvgColorScheme(svg, 'dark')).toBe(
      '<svg><style>.a{fill:#fff}</style></svg>'
    );
  });

  test('hasSvgColorScheme returns false for SVGs without color-scheme media rules', () => {
    expect(util.hasSvgColorScheme('<svg><circle r="10"/></svg>')).toBe(false);
  });

  test('renderSvg renders dark shields pill for ranked ladder', () => {
    const pillDark = badges.renderSvg(sampleData, {
      style: 'pill',
      ladder: 'rby',
      theme: 'dark',
    });
    expect(pillDark).toContain('height="22"');
    expect(pillDark).toContain('pkmn.ai · RBY');
    expect(pillDark).toContain('#1');
    expect(pillDark).toContain('1788 ±46');
    expect(pillDark).toContain('#161b22');
  });

  test('renderSvg renders Unranked pill for inactive ladder slot', () => {
    const unrankedPill = badges.renderSvg(sampleData, {style: 'pill', ladder: 'sv'});
    expect(unrankedPill).toContain('pkmn.ai · SV');
    expect(unrankedPill).toContain('Unranked');
  });

  test('computePillWidth treats sans-serif digits as uniform tabular width', () => {
    const withOnes: badges.AgentData = {
      ...sampleData,
      ladders: [{...sampleData.ladders[0], elo: 1111, ci95: 111}],
    };
    const withEights: badges.AgentData = {
      ...sampleData,
      ladders: [{...sampleData.ladders[0], elo: 8888, ci95: 888}],
    };
    expect(badges.computePillWidth(withOnes, 'rby')).toBe(
      badges.computePillWidth(withEights, 'rby')
    );
  });

  test('renderPng rasterizes SVG at 1x intrinsic width', async () => {
    const w = badges.computeCardWidth(sampleData);
    const svg = badges.renderSvg(sampleData, {style: 'card', theme: 'light'});
    const png1x = await badges.renderPng(svg, 1);
    // Verify PNG magic signature (89 50 4E 47) and IHDR width.
    expect(png1x.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(png1x.readUInt32BE(16)).toBe(w);
  });

  test('renderPng doubles intrinsic width at 2x scale', async () => {
    const w = badges.computeCardWidth(sampleData);
    const svg = badges.renderSvg(sampleData, {style: 'card', theme: 'light'});
    const png2x = await badges.renderPng(svg, 2);
    expect(png2x.readUInt32BE(16)).toBe(w * 2);
  });

  const withBadgeServer = async (fn: (base: string) => Promise<void>) => {
    const testDb = new Database(':memory:', {now: NOW});
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-badge-test-'));
    const tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    const app = polka();
    const arenaHandle = arena.register(app, {db: testDb, arenaSecret: ARENA_SECRET});
    render.register(app, {
      db: testDb,
      arena: arenaHandle,
      publicDir: tmpPublic,
      now: () => NOW,
    });
    const srv = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(srv.address() as {port: number}).port}`;
    try {
      testDb.syncLadders(undefined, NOW);
      forceLadderActive(testDb, 'gen1ou20261109');
      testDb.syncProjectsFromYaml(
        '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n',
        undefined,
        NOW
      );
      const alpha = testDb.getAgentBySlug('alpha')!;
      testDb.setAgentLadders(alpha.id, ['rby'], NOW);
      const v1 = testDb.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: NOW,
      });
      testDb.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: NOW});
      await fn(base);
    } finally {
      arenaHandle.close();
      srv.closeAllConnections();
      await new Promise<void>(resolve => srv.close(() => resolve()));
      testDb.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  };

  test('serves /projects/:slug/badge.svg with CSP headers', async () => {
    await withBadgeServer(async base => {
      const svgRes = await fetch(`${base}/projects/alpha/badge.svg`);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
      expect(svgRes.headers.get('cache-control')).toBe(badges.CACHE_CONTROL);
      expect(svgRes.headers.get('content-security-policy')).toBe(badges.SVG_CSP);
      expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(svgRes.headers.get('etag')).toBeTruthy();
      expect(await svgRes.text()).toContain('Alpha');
    });
  });

  test('revalidates /projects/:slug/badge.svg with 304 Not Modified', async () => {
    await withBadgeServer(async base => {
      const svgRes = await fetch(`${base}/projects/alpha/badge.svg`);
      const etag = svgRes.headers.get('etag')!;
      const notMod = await fetch(`${base}/projects/alpha/badge.svg`, {
        headers: {'If-None-Match': etag},
      });
      expect(notMod.status).toBe(304);
    });
  });

  test('serves /projects/:slug/badge.png with ETag', async () => {
    await withBadgeServer(async base => {
      const pngRes = await fetch(`${base}/projects/alpha/badge.png?ladder=rby&theme=dark`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toBe('image/png');
      expect(pngRes.headers.get('cache-control')).toBe(badges.CACHE_CONTROL);
      expect(pngRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(pngRes.headers.get('etag')).toBeTruthy();
      const pngBuf = Buffer.from(await pngRes.arrayBuffer());
      expect(pngBuf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
      expect(pngBuf.readUInt32BE(20)).toBe(22);
    });
  });

  test('revalidates /projects/:slug/badge.png with 304 Not Modified', async () => {
    await withBadgeServer(async base => {
      const pngRes = await fetch(`${base}/projects/alpha/badge.png?ladder=rby&theme=dark`);
      const pngEtag = pngRes.headers.get('etag')!;
      const pngNotMod = await fetch(`${base}/projects/alpha/badge.png?ladder=rby&theme=dark`, {
        headers: {'If-None-Match': pngEtag},
      });
      expect(pngNotMod.status).toBe(304);
    });
  });

  test('returns 404 for unknown project on badge endpoint', async () => {
    await withBadgeServer(async base => {
      const missingRes = await fetch(`${base}/projects/no-such-agent/badge.png`);
      expect(missingRes.status).toBe(404);
    });
  });

  test('returns 404 for unknown ladder query on badge endpoints', async () => {
    await withBadgeServer(async base => {
      const badLadderSvg = await fetch(`${base}/projects/alpha/badge.svg?ladder=evil-spoof`);
      expect(badLadderSvg.status).toBe(404);
      const badLadderPng = await fetch(
        `${base}/projects/alpha/badge.png?ladder=${'x'.repeat(200)}&scale=2`
      );
      expect(badLadderPng.status).toBe(404);
    });
  });

  test('resolves known inactive ladder ID to slot label on badge.svg', async () => {
    await withBadgeServer(async base => {
      const knownIdRes = await fetch(`${base}/projects/alpha/badge.svg?ladder=gen9ou20261109`);
      expect(knownIdRes.status).toBe(200);
      const knownIdSvg = await knownIdRes.text();
      expect(knownIdSvg).toContain('pkmn.ai · SV');
      expect(knownIdSvg).toContain('Unranked');
    });
  });

  test('renderSvg never reflects an unknown ladder string', () => {
    const svg = badges.renderSvg(sampleData, {style: 'pill', ladder: 'spoofed-text'});
    expect(svg).toContain('pkmn.ai · Arena');
    expect(svg).not.toContain('SPOOFED-TEXT');
  });
});

describe('Bo3 byot ladder rendering', () => {
  const renderBo3LiveHtml = async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-render-bo3-live-'));
    const tmpPublic = path.join(tmpDir, 'public');
    fs.mkdirSync(tmpPublic, {recursive: true});
    const db = new Database(':memory:', {now: NOW});
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmdbo3
  id: gen9championsvgc2026regmdbo3
  team: byot
  status: active
`, NOW);
      const h = await startRenderHarness({db, publicDir: tmpPublic, now: NOW});
      try {
        h.arenaHandle.setLiveState({
          stale: false,
          updatedAt: NOW,
          live: {
            heartbeatSeq: 31,
            matchId: 'vgc-bo3-live-1',
            ladderId: 'gen9championsvgc2026regmdbo3',
            slot: 'vgc',
            format: 'gen9championsvgc2026regmdbo3',
            game: 3,
            bestOf: 3,
            swapped: false,
            turn: 4,
            activeSlot: 'p1',
            turnStartedAt: NOW - 2,
            turnBudgetSeconds: 55,
            incrementSeconds: 0,
            summaries: [
              {
                winnerSlot: 'p1',
                turns: 8,
                endReason: 'win',
                p1: {bankSeconds: 140, meanTurnMillis: 240, ram: 800},
                p2: {bankSeconds: 130, meanTurnMillis: 310, ram: 900},
              },
              {
                winnerSlot: 'p2',
                turns: 11,
                endReason: 'win',
                p1: {bankSeconds: 120, meanTurnMillis: 280, ram: 820},
                p2: {bankSeconds: 135, meanTurnMillis: 290, ram: 910},
              },
            ],
            p1: {
              slug: 'foul-play',
              name: 'Foul Play',
              version: '1.0.0',
              bankSeconds: 115,
              lastTurnMillis: 260,
              meanTurnMillis: 255,
              ram: 830,
            },
            p2: {
              slug: 'jaxcalibur',
              name: 'Jaxcalibur',
              version: '1.0.0',
              bankSeconds: 128,
              lastTurnMillis: 300,
              meanTurnMillis: 295,
              ram: 920,
            },
          },
        });
        return await h.getText('/arena/battles/');
      } finally {
        await h.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  };

  const sampleBo3HistoryMatch = (): arena.BattleHistoryEntry => ({
    id: 'vgc-bo3-hist-1',
    ladderId: 'gen9championsvgc2026regmdbo3',
    slot: 'vgc',
    ladderName: 'VGC',
    ladderHref: '/arena/ladders/vgc/',
    ladderStatus: 'settling',
    format: 'gen9championsvgc2026regmdbo3',
    teamMode: 'byot',
    bestOf: 3,
    seed: '1,2,3,4',
    outcome: 'W',
    category: 'WLW',
    completedAt: NOW,
    p1: {slug: 'alpha', name: 'Alpha', version: '1.0', initMillis: 800, meanTurnMillis: 240,
      peakRam: 800},
    p2: {slug: 'beta', name: 'Beta', version: '1.0', initMillis: 700, meanTurnMillis: 290,
      peakRam: 900},
    games: [
      {
        gameNumber: 1, seed: '1,2,3,4', outcome: 'W', turns: 8, endReason: 'win',
        logHref: '/arena/ladders/gen9championsvgc2026regmdbo3/vgc-bo3-hist-1a.log.json',
        p1: {bankSeconds: 140, peakRam: 800, initMillis: 800, meanTurnMillis: 240},
        p2: {bankSeconds: 130, peakRam: 900, initMillis: 700, meanTurnMillis: 290},
      },
      {
        gameNumber: 2, seed: '5,6,7,8', outcome: 'L', turns: 10, endReason: 'win',
        logHref: '/arena/ladders/gen9championsvgc2026regmdbo3/vgc-bo3-hist-1b.log.json',
        p1: {bankSeconds: 135, peakRam: 800, initMillis: 0, meanTurnMillis: 250},
        p2: {bankSeconds: 132, peakRam: 900, initMillis: 0, meanTurnMillis: 280},
      },
      {
        gameNumber: 3, seed: '9,10,11,12', outcome: 'W', turns: 7, endReason: 'win',
        logHref: '/arena/ladders/gen9championsvgc2026regmdbo3/vgc-bo3-hist-1c.log.json',
        p1: {bankSeconds: 138, peakRam: 800, initMillis: 0, meanTurnMillis: 230},
        p2: {bankSeconds: 128, peakRam: 900, initMillis: 0, meanTurnMillis: 300},
      },
    ],
  });

  test('renders Bo3 live Game 3 stacked prior game summaries', async () => {
    const html = await renderBo3LiveHtml();
    expect(html).toContain('Game 3 / 3');
    expect(html).toContain('id="live-g1"');
    expect(html).toContain('id="live-g2"');
  });

  test('keeps fixed P1/P2 seats on Bo3 live Game 3', async () => {
    const html = await renderBo3LiveHtml();
    const p1Start = html.indexOf('id="slot-p1"');
    const p2Start = html.indexOf('id="slot-p2"');
    const p2Timers = html.indexOf('class="slot-timers"', p2Start);
    expect(p1Start).toBeGreaterThan(-1);
    expect(p2Start).toBeGreaterThan(p1Start);
    expect(p2Timers).toBeGreaterThan(p2Start);
    expect(html.slice(p1Start, p2Start)).toContain('Foul Play');
    expect(html.slice(p2Start, p2Timers)).toContain('Jaxcalibur');
  });

  test('renders 3-game Bo3 history detail with bo3-grid replay attributes', () => {
    const html = render.battleInlineDetailHtml(sampleBo3HistoryMatch());
    expect(html).toContain('battle-detail-grid bo3-grid');
    expect(html).toContain('data-total-games="3"');
    expect(html).toContain('data-same-seats="1"');
    expect(html).toContain('data-g1-log="');
    expect(html).toContain('data-g2-log="');
    expect(html).toContain('data-g3-log="');
    expect(html).toContain('<span>Game 3</span>');
  });

  test('keeps fixed P1/P2 seats in Bo3 history Game 2 detail', () => {
    const html = render.battleInlineDetailHtml(sampleBo3HistoryMatch());
    const g2Start = html.indexOf('<span>Game 2</span>');
    const g3Start = html.indexOf('<span>Game 3</span>');
    expect(g2Start).toBeGreaterThan(-1);
    expect(g3Start).toBeGreaterThan(g2Start);
    expect(html.slice(g2Start, g3Start)).toContain('<span>P1 Alpha</span>');
    expect(html.slice(g2Start, g3Start)).toContain('<span>P2 <strong>Beta</strong></span>');
  });

  test('renders series-aware W-T-L header tooltip for byot ladders', () => {
    expect(ui.wtlHeaderTitle({team: 'byot', bestOf: 3})).toBe(
      'Best-of-3 match Wins – Ties – Losses'
    );
    expect(ui.wtlHeaderTitle({team: 'byot', bestOf: 1})).toBe(
      'Match Wins – Ties – Losses'
    );
    expect(render.formatMatchRecordTooltip(
      {ww: 6, wt: 0, split: 1, tl: 0, ll: 3},
      {series: true, bestOf: 3}
    )).toBe('10 Best-of-3 matches (6 W · 1 T · 3 L)');
  });

  test('formats Bo3, Bo1, tied series outcomes in renderMatchOutcomeDisplay', () => {
    expect(String(fmt.renderMatchOutcomeDisplay('WLW').node)).toBe('<strong>2</strong>–1');
    expect(String(fmt.renderMatchOutcomeDisplay('WTL').node)).toBe('1.5–1.5');
    expect(String(fmt.renderMatchOutcomeDisplay('W').node)).toBe('<strong>1</strong>–0');
    expect(String(fmt.renderMatchOutcomeDisplay('L').node)).toBe('0–<strong>1</strong>');
  });

  test('formats Bo1 profile match row without redundant parenthesized sequence', () => {
    const bo1Match: arena.BattleHistoryEntry = {
      ...sampleBo3HistoryMatch(),
      bestOf: 1,
      category: 'W',
      games: [sampleBo3HistoryMatch().games[0]],
    };
    const bo1Html = String(profileUi.renderProfileMatchRowPair({
      match: bo1Match,
      agentSlug: 'alpha',
      activeVersion: 'all',
      nowSeconds: NOW,
      resolveHref: () => undefined,
      ladderHash: 'vgc',
    }));
    expect(bo1Html).toContain('<span class="yes">W</span></td>');
    expect(bo1Html).not.toContain('(W)');

    const bo3Html = String(profileUi.renderProfileMatchRowPair({
      match: sampleBo3HistoryMatch(),
      agentSlug: 'alpha',
      activeVersion: 'all',
      nowSeconds: NOW,
      resolveHref: () => undefined,
      ladderHash: 'vgc',
    }));
    expect(bo3Html).toContain('(WLW)');
  });

  test('omits bo3-grid on 2-0 clinch detail while suppressing zero Game 2 initMillis', () => {
    const base = sampleBo3HistoryMatch();
    const sweep: arena.BattleHistoryEntry = {
      ...base,
      category: 'WW',
      games: [base.games[0], {...base.games[1], outcome: 'W'}],
    };
    const html = render.battleInlineDetailHtml(sweep);
    expect(html).toContain('class="battle-detail-grid"');
    expect(html).not.toContain('bo3-grid');
    const g2Start = html.indexOf('<span>Game 2</span>');
    expect(g2Start).toBeGreaterThan(-1);
    expect(html.slice(g2Start)).not.toContain('Init:');
  });

  test('omits 2-column battle-detail-grid on single-game Bo1 byot detail', () => {
    const base = sampleBo3HistoryMatch();
    const bo1: arena.BattleHistoryEntry = {
      ...base,
      bestOf: 1,
      category: 'W',
      games: [base.games[0]],
    };
    const html = render.battleInlineDetailHtml(bo1);
    expect(html).toContain('data-single-game="1"');
    expect(html).not.toContain('battle-detail-grid');
  });

  test('omits Game 1 / 1 counter on live Bo1 byot panel header', () => {
    const html = String(battlesUi.renderLivePanelInnerNode({
      liveDoc: {
        stale: false,
        updatedAt: NOW,
        live: {
          heartbeatSeq: 1,
          matchId: 'vgc-bo1-1',
          ladderId: 'gen9championsvgc2026regmd',
          slot: 'vgc',
          format: 'gen9championsvgc2026regmd',
          game: 1,
          bestOf: 1,
          swapped: false,
          turn: 3,
          activeSlot: 'p1',
          turnStartedAt: NOW - 1,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: {
            slug: 'alpha', name: 'Alpha', version: '1.0',
            bankSeconds: 120, lastTurnMillis: 200, meanTurnMillis: 200, ram: 800,
          },
          p2: {
            slug: 'beta', name: 'Beta', version: '1.0',
            bankSeconds: 120, lastTurnMillis: 200, meanTurnMillis: 200, ram: 800,
          },
        },
        recentMatches: [],
      },
      nowSeconds: NOW,
      resolveHref: () => undefined,
    }));
    expect(html).not.toContain('Game 1 / 1');
    expect(html).toContain('Turn 3');
  });

  test('renders deferred-privacy chart tooltip on active byot win-probability chart', () => {
    const base = sampleBo3HistoryMatch();
    const activeByot: arena.BattleHistoryEntry = {
      ...base,
      ladderStatus: 'active',
      games: base.games.map(g => ({
        ...g,
        logHref: undefined,
        winHistory: [{turn: 1, p1: 0.6, p2: 0.4}, {turn: 3, p1: 0.8, p2: 0.2}],
      })),
    };
    const html = render.battleInlineDetailHtml(activeByot);
    expect(html).toContain('exact replays are published once the ladder stops accepting entries');
  });
});
