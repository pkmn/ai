import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {pathToFileURL} from 'url';
import * as zlib from 'zlib';

import polka from 'polka';

import * as redditFeed from '../arena/scripts/fetch-reddit-feed';
import * as dbMod from '../db';
import * as account from '../server/account';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as serverTeams from '../server/teams';
import * as util from '../static/util';

const SHA_A = 'a'.repeat(64);

const AUTH_CFG: auth.Config = {
  sessionSecret: 'test-session-secret-0123456789abcdef',
  github: {
    clientId: 'gh-client',
    clientSecret: 'gh-secret',
  },
  discord: {
    clientId: 'dc-client',
    clientSecret: 'dc-secret',
  },
};

const TEAM_ONE = [
  'Armarouge @ Life Orb',
  'Ability: Flash Fire',
  'EVs: 32 HP / 32 SpA / 2 SpD',
  'Quiet Nature',
  '- Armor Cannon',
  '- Aura Sphere',
  '- Expanding Force',
  '- Protect',
  '',
  'Gallade @ Galladite',
  'Ability: Sharpness',
  'EVs: 32 HP / 32 Atk / 2 Def',
  'Brave Nature',
  '- Protect',
  '- Psycho Cut',
  '- Sacred Sword',
  '- Trick Room',
  '',
  'Gardevoir @ Gardevoirite',
  'Ability: Trace',
  'EVs: 32 HP / 2 Def / 32 SpA',
  'Quiet Nature',
  '- Expanding Force',
  '- Hyper Voice',
  '- Protect',
  '- Trick Room',
  '',
  'Indeedee-F @ Psychic Seed',
  'Ability: Psychic Surge',
  'EVs: 32 HP / 32 Def / 2 SpD',
  'Relaxed Nature',
  '- Follow Me',
  '- Helping Hand',
  '- Psychic',
  '- Trick Room',
  '',
  'Torkoal @ Charcoal',
  'Ability: Drought',
  'EVs: 32 HP / 1 Def / 32 SpA / 1 SpD',
  'Quiet Nature',
  '- Earth Power',
  '- Eruption',
  '- Protect',
  '- Weather Ball',
  '',
  'Venusaur @ Focus Sash',
  'Ability: Chlorophyll',
  'EVs: 2 HP / 32 SpA / 32 Spe',
  'Modest Nature',
  '- Leaf Storm',
  '- Protect',
  '- Sleep Powder',
  '- Sludge Bomb',
].join('\n');

const TEAM_TWO = [
  'Archaludon @ Leftovers',
  'Ability: Stamina',
  'EVs: 30 HP / 1 Def / 25 SpD / 10 Spe',
  'Calm Nature',
  '- Dragon Pulse',
  '- Electro Shot',
  '- Protect',
  '- Snarl',
  '',
  'Farigiraf @ Sitrus Berry',
  'Ability: Armor Tail',
  'EVs: 29 HP / 18 Def / 19 SpD',
  'Quiet Nature',
  '- Helping Hand',
  '- Protect',
  '- Psychic',
  '- Trick Room',
  '',
  'Golisopod @ Golisopite',
  'Ability: Emergency Exit',
  'EVs: 31 HP / 10 Atk / 24 SpD / 1 Spe',
  'Adamant Nature',
  '- Iron Head',
  '- Leech Life',
  '- Sucker Punch',
  '- Swords Dance',
  '',
  'Incineroar @ Chople Berry',
  'Ability: Intimidate',
  'EVs: 32 HP / 10 Def / 1 SpD / 23 Spe',
  'Impish Nature',
  '- Darkest Lariat',
  '- Fake Out',
  '- Flare Blitz',
  '- Parting Shot',
  '',
  'Pelipper @ Focus Sash',
  'Ability: Drizzle',
  'EVs: 2 HP / 32 SpA / 32 Spe',
  'Modest Nature',
  '- Hurricane',
  '- Protect',
  '- Weather Ball',
  '- Wide Guard',
  '',
  'Raichu @ Raichunite Y',
  'Ability: Lightning Rod',
  'EVs: 32 HP / 1 Def / 1 SpD / 32 Spe',
  'Timid Nature',
  '- Encore',
  '- Focus Blast',
  '- Protect',
  '- Zap Cannon',
].join('\n');

const TEAM_TWO_SHOWTEAM = [
  'Archaludon||leftovers|stamina|DragonPulse,ElectroShot,Protect,Snarl|Calm|||||50|',
  'Farigiraf||sitrusberry|armortail|HelpingHand,Protect,Psychic,TrickRoom|Quiet|||||50|',
  'Golisopod||golisopite|emergencyexit|IronHead,LeechLife,SuckerPunch,SwordsDance|Adamant|||||50|',
  'Incineroar||chopleberry|intimidate|DarkestLariat,FakeOut,FlareBlitz,PartingShot|Impish|||||50|',
  'Pelipper||focussash|drizzle|Hurricane,Protect,WeatherBall,WideGuard|Modest|||||50|',
  'Raichu||raichunitey|lightningrod|Encore,FocusBlast,Protect,ZapCannon|Timid|||||50|',
].join(']');

const TEAM_ONE_SHOWTEAM = [
  'Armarouge||lifeorb|flashfire|ArmorCannon,AuraSphere,ExpandingForce,Protect|Quiet|||||50|',
  'Gallade||galladite|sharpness|Protect,PsychoCut,SacredSword,TrickRoom|Brave|||||50|',
  'Gardevoir||gardevoirite|trace|ExpandingForce,HyperVoice,Protect,TrickRoom|Quiet|||||50|',
  'Indeedee-F||psychicseed|psychicsurge|FollowMe,HelpingHand,Psychic,TrickRoom|Relaxed|||||50|',
  'Torkoal||charcoal|drought|EarthPower,Eruption,Protect,WeatherBall|Quiet|||||50|',
  'Venusaur||focussash|chlorophyll|LeafStorm,Protect,SleepPowder,SludgeBomb|Modest|||||50|',
].join(']');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('runtime pools resolution', () => {
  test('resolvePoolDir maps vgc.bot entries under runtime poolsDir', () => {
    expect(dbMod.resolvePoolDir('vgc.bot/gen9championsvgc2026regmc', '/var/lib/pkmn/pools'))
      .toBe('/var/lib/pkmn/pools/vgc.bot/gen9championsvgc2026regmc');
  });

  test('resolvePoolDir maps pkmn/teams entries under runtime poolsDir', () => {
    expect(dbMod.resolvePoolDir('pkmn/teams/gen9championsvgc2026regmc', '/var/lib/pkmn/pools'))
      .toBe('/var/lib/pkmn/pools/pkmn/teams/gen9championsvgc2026regmc');
  });

  test('resolvePoolDir maps static teams entries relative to repo root', () => {
    expect(dbMod.resolvePoolDir('teams/pkmn_stuff/teams/Teams_real', '/var/lib/pkmn/pools'))
      .toBe(util.root('teams/pkmn_stuff/teams/Teams_real'));
  });

  test('vgcBotFormatForPoolDir extracts format from relative vgc.bot paths', () => {
    expect(dbMod.vgcBotFormatForPoolDir('vgc.bot/gen9championsvgc2026regmc'))
      .toBe('gen9championsvgc2026regmc');
  });

  test('vgcBotFormatForPoolDir extracts format from absolute vgc.bot paths', () => {
    expect(dbMod.vgcBotFormatForPoolDir('/var/lib/pkmn/pools/vgc.bot/gen9championsvgc2026regmd/'))
      .toBe('gen9championsvgc2026regmd');
  });

  test('vgcBotFormatForPoolDir ignores non-vgc.bot runtime paths', () => {
    expect(dbMod.vgcBotFormatForPoolDir('/var/lib/pkmn/pools/pkmn/teams/gen9championsvgc2026regmc'))
      .toBeUndefined();
  });

  test('loadActiveVgcBotFormats filters to upcoming or active ladders', () => {
    const dir = makeTempDir('pkmn-ladders-yml-');
    try {
      const file = path.join(dir, 'ladders.yml');
      fs.writeFileSync(file, [
        '- name: VGC Old',
        '  format: gen9championsvgc2026regmb',
        '  id: gen9championsvgc2026regmb',
        '  team: pools',
        '  status: archived',
        '  teams: 20',
        '  pools:',
        '    - vgc.bot/gen9championsvgc2026regmb',
        '- name: VGC',
        '  format: gen9championsvgc2026regmc',
        '  id: gen9championsvgc2026regmc',
        '  team: pools',
        '  status: active',
        '  teams: 20',
        '  pools:',
        '    - pkmn/teams/gen9championsvgc2026regmc',
        '    - vgc.bot/gen9championsvgc2026regmc',
      ].join('\n'));
      expect(dbMod.loadActiveVgcBotFormats(file)).toEqual(['gen9championsvgc2026regmc']);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('loadReferencePool mtime reload', () => {
  afterEach(() => {
    serverTeams.clearReferencePoolCache();
  });

  test('reloads reference pool automatically when .cursor.json advances', () => {
    const dir = makeTempDir('pkmn-pool-mtime-');
    try {
      const poolDir = path.join(dir, 'vgc.bot', 'gen9championsvgc2026regmc');
      fs.mkdirSync(poolDir, {recursive: true});
      fs.writeFileSync(path.join(poolDir, 'team-one'), TEAM_ONE);
      fs.writeFileSync(path.join(poolDir, '.cursor.json'), '{"v":1}\n');

      const first = serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir]);
      expect(first.map(e => e.id)).toEqual(['team-one']);

      fs.writeFileSync(path.join(poolDir, 'team-two'), TEAM_TWO);
      const cursorPath = path.join(poolDir, '.cursor.json');
      fs.writeFileSync(cursorPath, '{"v":2,"updated":true}\n');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cursorPath, future, future);

      const second = serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir]);
      expect(second.map(e => e.id)).toEqual(['team-one', 'team-two']);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('reloads reference pool when directory is created after initial missing check', () => {
    const dir = makeTempDir('pkmn-pool-late-');
    try {
      const poolDir = path.join(dir, 'vgc.bot', 'gen9championsvgc2026regmc');
      expect(serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir])).toEqual([]);

      fs.mkdirSync(poolDir, {recursive: true});
      fs.writeFileSync(path.join(poolDir, 'team-one'), TEAM_ONE);
      const loaded = serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir]);
      expect(loaded.map(e => e.id)).toEqual(['team-one']);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('reloads reference pool when README.md updates without .cursor.json', () => {
    const dir = makeTempDir('pkmn-pool-readme-');
    try {
      const poolDir = path.join(dir, 'pkmn', 'teams', 'gen9championsvgc2026regmc');
      fs.mkdirSync(poolDir, {recursive: true});
      fs.writeFileSync(path.join(poolDir, 'team-one'), TEAM_ONE);
      fs.writeFileSync(path.join(poolDir, 'README.md'), '# initial\n');

      const first = serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir]);
      expect(first.map(e => e.id)).toEqual(['team-one']);

      fs.writeFileSync(path.join(poolDir, 'team-two'), TEAM_TWO);
      const readmePath = path.join(poolDir, 'README.md');
      fs.writeFileSync(readmePath, '# updated\n| row |\n');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(readmePath, future, future);

      const second = serverTeams.loadReferencePool('gen9championsvgc2026regmc', [poolDir]);
      expect(second.map(e => e.id)).toEqual(['team-one', 'team-two']);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('refreshVgcBotPool coalescing', () => {
  test('coalesces concurrent refresh calls into one child process invocation', async () => {
    const dir = makeTempDir('pkmn-refresh-coalesce-');
    try {
      const countFile = path.join(dir, 'count.txt');
      const scriptPath = path.join(dir, 'fake-reconstruct.mjs');
      fs.writeFileSync(scriptPath, [
        "import fs from 'node:fs';",
        `fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');`,
        'await new Promise(r => setTimeout(r, 150));',
      ].join('\n'));

      await Promise.all([
        serverTeams.refreshVgcBotPool('gen9championsvgc2026regmc', {poolsDir: dir, scriptPath}),
        serverTeams.refreshVgcBotPool('gen9championsvgc2026regmc', {poolsDir: dir, scriptPath}),
        serverTeams.refreshVgcBotPool('gen9championsvgc2026regmc', {poolsDir: dir, scriptPath}),
      ]);

      const runs = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
      expect(runs).toHaveLength(1);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('falls back cleanly without throwing when refresh script exits non-zero', async () => {
    const dir = makeTempDir('pkmn-refresh-fail-');
    const origError = console.error;
    console.error = () => {};
    try {
      const scriptPath = path.join(dir, 'fail-reconstruct.mjs');
      fs.writeFileSync(scriptPath, 'process.exit(1);\n');
      await expect(
        serverTeams.refreshVgcBotPool('gen9championsvgc2026regmc', {poolsDir: dir, scriptPath})
      ).resolves.toBeUndefined();
    } finally {
      console.error = origError;
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('on-demand pool refresh in POST /api/submissions', () => {
  let tmpDir: string;
  let vgcPoolDir: string;
  let db: dbMod.Database;
  let server: http.Server;
  let baseUrl: string;
  let currentApp: polka.Polka | undefined;
  let refreshedFormats: string[];

  beforeAll(async () => {
    tmpDir = makeTempDir('pkmn-account-refresh-');
    server = http.createServer((req, res) => {
      if (!currentApp) {
        res.statusCode = 500;
        res.end();
        return;
      }
      currentApp.handler(req as any, res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as {port: number};
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  beforeEach(() => {
    serverTeams.clearReferencePoolCache();
    refreshedFormats = [];
    vgcPoolDir = path.join(tmpDir, `run-${Math.random().toString(36).slice(2)}`,
      'vgc.bot', 'gen9championsvgc2026regmc');
    fs.mkdirSync(vgcPoolDir, {recursive: true});

    db = new dbMod.Database(':memory:');
    db.syncLadders();
    const projectsYaml = [
      '- name: TestAgent',
      '  active: 2026',
      '  license: MIT',
      '  source: https://github.com/pkmn/test-agent',
      '  language: TypeScript',
      '  arena:',
      '    owners:',
      '      tester: tester.5001',
    ].join('\n');
    db.syncProjectsFromYaml(projectsYaml, path.join(tmpDir, 'avatars'), 1_700_000_000);
    db.setAgentLadders('testagent', ['rby', 'vgc'], 1_700_000_000);
    db.linkDeveloperDiscord('tester', '999000111', 'tester');
    db.db.prepare("UPDATE ladders SET status = 'active'").run();
    db.db.prepare('UPDATE ladders SET teams = 1 WHERE id = ?').run('gen9championsvgc2026regmc');
    db.syncDiscordMembers([
      {id: '999000111', username: 'tester'},
    ], 1_700_000_000);

    const authInst = new auth.Auth({
      config: AUTH_CFG,
      db,
      isAuthorizedGitHub: login => login === 'tester',
    });
    const app = polka();
    authInst.register(app);
    account.register(app, {
      db,
      auth: authInst,
      poolsByLadder: new Map([['gen9championsvgc2026regmc', [vgcPoolDir]]]),
      refreshVgcBotPool: format => {
        refreshedFormats.push(format);
        fs.writeFileSync(path.join(vgcPoolDir, 'fresh-live-team'), TEAM_ONE);
        const cursorPath = path.join(vgcPoolDir, '.cursor.json');
        fs.writeFileSync(cursorPath, JSON.stringify({refreshed: refreshedFormats.length}));
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(cursorPath, future, future);
        return Promise.resolve();
      },
      now: () => 1_700_000_100,
    });
    currentApp = app;
  });

  afterEach(() => {
    currentApp = undefined;
    db.close();
  });

  const cookie = () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const tok = auth.signToken({github: {id: 1001, login: 'tester'}, exp}, AUTH_CFG.sessionSecret);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(tok)}`;
  };

  test('rejects a team added during on-demand vgc.bot refresh', async () => {
    const res = await fetch(`${baseUrl}/api/submissions`, {
      method: 'POST',
      headers: {
        Cookie: cookie(),
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/test.tar.zst',
        sha256: SHA_A,
        ladders: ['VGC'],
        teams: TEAM_ONE,
      }),
    });
    expect(refreshedFormats).toEqual(['gen9championsvgc2026regmc']);
    expect(res.status).toBe(400);
    const body = await res.json() as {error: string};
    expect(body.error).toContain('fresh-live-team');
  });

  test('skips vgc.bot pool refresh when submitting to non-pools ladders', async () => {
    const res = await fetch(`${baseUrl}/api/submissions`, {
      method: 'POST',
      headers: {
        Cookie: cookie(),
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/test.tar.zst',
        sha256: SHA_A,
        ladders: ['RBY'],
      }),
    });
    expect(res.status).toBe(201);
    expect(refreshedFormats).toEqual([]);
  });
});

const RECONSTRUCT_SCRIPT = util.root('private', 'teams', 'reconstruct-teams.ts');

const describeWithReconstruct = fs.existsSync(RECONSTRUCT_SCRIPT) ? describe : describe.skip;

describeWithReconstruct(
  'private/teams/reconstruct-teams.ts two-tier pipeline',
  () => {
    test('ingests archive then catches newly played OTS team via --live-only', async () => {
      const workDir = makeTempDir('pkmn-reconstruct-e2e-');
      const basePoolDir = path.join(workDir, 'base-pool');
      const dataRoot = path.join(workDir, 'pools');
      fs.mkdirSync(basePoolDir, {recursive: true});

      const archiveBattle = {
        id: 100,
        ladder: 'gen9championsvgc2026regmcots',
        format: 'gen9championsvgc2026regmcots',
        teams: 'own',
        p1: {
          bot: {id: 'bot-a', name: 'BotA'},
          team: ['Armarouge', 'Gallade', 'Gardevoir', 'Indeedee-F', 'Torkoal', 'Venusaur']
            .map(species => ({species})),
          ratingBefore: 1500,
          ratingAfter: 1520,
        },
        p2: {
          bot: {id: 'bot-b', name: 'BotB'},
          team: ['Armarouge', 'Gallade', 'Gardevoir', 'Indeedee-F', 'Torkoal', 'Venusaur']
            .map(species => ({species})),
          ratingBefore: 1500,
          ratingAfter: 1480,
        },
        endedAt: Date.parse('2026-11-30T12:00:00Z'),
        log:
          `|showteam|p1|${TEAM_ONE_SHOWTEAM}\n` +
          `|showteam|p2|${TEAM_ONE_SHOWTEAM}\n|turn|1\n|win|BotA\n`,
      };
      const gzArchive = zlib.gzipSync(`${JSON.stringify(archiveBattle)}\n`);
      const archiveSha = crypto.createHash('sha256').update(gzArchive).digest('hex');

      let liveReady = false;
      const liveLog =
        `|showteam|p1|${TEAM_TWO_SHOWTEAM}\n` +
        `|showteam|p2|${TEAM_ONE_SHOWTEAM}\n|turn|1\n|win|BotC\n`;

      const mockServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/api/archives') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            days: [{
              day: '2026-11-30',
              url: '/api/archives/2026-11-30.jsonl.gz',
              battles: 1,
              bytes: gzArchive.length,
              sha256: archiveSha,
            }],
          }));
          return;
        }
        if (reqUrl.pathname === '/api/archives/2026-11-30.jsonl.gz') {
          res.end(gzArchive);
          return;
        }
        if (reqUrl.pathname === '/api/battles') {
          const after = Number(reqUrl.searchParams.get('after') ?? '0');
          res.setHeader('Content-Type', 'application/json');
          if (!liveReady || after >= 200) {
            res.end(JSON.stringify({battles: [], nextBefore: null}));
            return;
          }
          res.end(JSON.stringify({
            battles: [{
              id: 200,
              format: 'gen9championsvgc2026regmcots',
              teams: 'own',
              p1: {
                bot: {id: 'bot-c', name: 'BotC'},
                team: ['Archaludon', 'Farigiraf', 'Golisopod', 'Incineroar', 'Pelipper', 'Raichu']
                  .map(species => ({species})),
                ratingBefore: 1600,
                ratingAfter: 1615,
              },
              p2: archiveBattle.p1,
              endedAt: Date.parse('2026-12-01T02:00:00Z'),
            }],
            nextBefore: null,
          }));
          return;
        }
        if (reqUrl.pathname === '/api/battles/200/log') {
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(liveLog);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', resolve));
      const {port} = mockServer.address() as {port: number};
      const apiBase = `http://127.0.0.1:${port}`;
      const outDir = path.join(dataRoot, 'vgc.bot', 'gen9championsvgc2026regmc');

      try {
        // Layer 1 archive sync: ingests 2026-11-30, writes TEAM_ONE, deletes temp .jsonl.gz
        const {execFile} = await import('child_process');
        const {promisify} = await import('util');
        const execFileAsync = promisify(execFile);
        await execFileAsync(process.execPath, [
          RECONSTRUCT_SCRIPT,
          '--format', 'gen9championsvgc2026regmc',
          '--dir', dataRoot,
          '--pool', basePoolDir,
          '--api-base', apiBase,
          '--quiet',
        ]);

        expect(fs.existsSync(path.join(dataRoot, 'vgc.bot', 'archives', '2026-11-30.jsonl.gz')))
          .toBe(false);
        expect(fs.existsSync(path.join(dataRoot, 'vgc.bot',
          'archive-index-gen9championsvgc2026regmc.json'))).toBe(true);

        const afterArchive = serverTeams.validateCompetitorTeamsIncremental(
          TEAM_TWO,
          {format: 'gen9championsvgc2026regmc', pools: [outDir], teams: 1}
        );
        expect(afterArchive.complete).toBe(true);

        // Now TEAM_TWO is played live on vgc.bot; --live-only catches it immediately!
        liveReady = true;
        await execFileAsync(process.execPath, [
          RECONSTRUCT_SCRIPT,
          '--format', 'gen9championsvgc2026regmc',
          '--dir', dataRoot,
          '--pool', basePoolDir,
          '--api-base', apiBase,
          '--live-only',
          '--quiet',
        ]);

        const afterLive = serverTeams.validateCompetitorTeamsIncremental(
          TEAM_TWO,
          {format: 'gen9championsvgc2026regmc', pools: [outDir], teams: 1}
        );
        expect(afterLive.complete).toBe(false);
        expect(afterLive.rejections).toHaveLength(1);
      } finally {
        serverTeams.clearReferencePoolCache();
        await new Promise<void>(resolve => mockServer.close(() => resolve()));
        fs.rmSync(workDir, {recursive: true, force: true});
      }
    });
  }
);

describe('Reddit RSS relay (maintenance -> /api/arena/reddit-feed)', () => {
  async function withRedditFeedServer(
    fn: (url: string, tmpDir: string) => Promise<void>
  ) {
    const tmpDir = makeTempDir('pkmn-reddit-feed-');
    const db = new dbMod.Database(':memory:');
    const app = polka();
    arena.register(app, {
      db,
      arenaSecret: 'secret-token',
      poolsDir: path.join(tmpDir, 'pools'),
    });
    const server = http.createServer((req, res) => app.handler(req as any, res));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as {port: number};
    try {
      await fn(`http://127.0.0.1:${port}/api/arena/reddit-feed`, tmpDir);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }

  test('POST /api/arena/reddit-feed rejects requests without Bearer auth', async () => {
    await withRedditFeedServer(async url => {
      const unauth = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({fetchedAt: '2026-12-06T10:00:00Z', entries: []}),
      });
      expect(unauth.status).toBe(401);
    });
  });

  test('POST /api/arena/reddit-feed writes reddit-feed.json atomically', async () => {
    await withRedditFeedServer(async (url, tmpDir) => {
      const payload = {
        fetchedAt: '2026-12-06T10:00:00Z',
        entries: [{
          source: 'r/VGC',
          fallback: 'gen9vgc2025regi',
          title: 'Reg M-D sample',
          link: 'https://www.reddit.com/r/VGC/comments/abc123/reg_md/',
          date: '2026-12-06T09:00:00Z',
          pasteIds: ['0123456789abcdef'],
        }],
      };
      const ok = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ok: true, count: 1});

      const saved = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'pools', 'pkmn', 'state', 'reddit-feed.json'), 'utf8')
      );
      expect(saved).toEqual(payload);
    });
  });

  test('parseRedditRssEntries parses Atom feed entries', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Reg M-D Team &amp; Guide</title>
    <link href="https://www.reddit.com/r/VGC/comments/xyz999/reg_md/"/>
    <published>2026-12-05T18:30:00+00:00</published>
    <content type="html">&lt;a href="https://pokepast.es/0123456789ABCDEF"&gt;paste&lt;/a&gt;
      and https://pokepast.es/fedcba9876543210</content>
  </entry>
</feed>`;
    expect(redditFeed.parseRedditRssEntries(xml, 'r/VGC', 'gen9vgc2025regi')).toEqual([
      {
        source: 'r/VGC',
        fallback: 'gen9vgc2025regi',
        title: 'Reg M-D Team & Guide',
        link: 'https://www.reddit.com/r/VGC/comments/xyz999/reg_md/',
        date: '2026-12-05T18:30:00+00:00',
        pasteIds: ['0123456789abcdef', 'fedcba9876543210'],
      },
    ]);
  });

  test('resolveRedditCommentRssUrl normalizes https://www.reddit.com links', () => {
    expect(
      redditFeed.resolveRedditCommentRssUrl(
        'https://www.reddit.com/r/stunfisk/comments/abc123/team_bazaar_tuesday/'
      )
    ).toBe('https://www.reddit.com/r/stunfisk/comments/abc123/team_bazaar_tuesday.rss');
  });

  test('resolveRedditCommentRssUrl rejects non-Reddit or non-HTTPS links', () => {
    expect(
      redditFeed.resolveRedditCommentRssUrl('https://evil.example/r/stunfisk/comments/abc/')
    ).toBeUndefined();
    expect(
      redditFeed.resolveRedditCommentRssUrl('http://www.reddit.com/r/stunfisk/comments/abc/')
    ).toBeUndefined();
    expect(redditFeed.resolveRedditCommentRssUrl('not-a-url')).toBeUndefined();
  });

  test('postRedditFeed skips POST when zero entries were fetched', async () => {
    const origFetch = globalThis.fetch;
    const origWarn = console.warn;
    let called = 0;
    console.warn = () => undefined;
    globalThis.fetch = (() => {
      called++;
      return Promise.resolve({ok: true, status: 200});
    }) as unknown as typeof fetch;
    try {
      expect(await redditFeed.postRedditFeed('http://127.0.0.1:1234', 'secret', [])).toBe(false);
      expect(called).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      console.warn = origWarn;
    }
  });
});

const REGULATIONS_SCRIPT = util.root('private', 'teams', 'regulations.ts');
const CLEAN_TEAMS_SCRIPT = util.root('private', 'teams', 'clean-teams.ts');
const describeWithTeamsScripts =
  fs.existsSync(REGULATIONS_SCRIPT) && fs.existsSync(CLEAN_TEAMS_SCRIPT)
    ? describe
    : describe.skip;

describeWithTeamsScripts('private/teams regulation dates and layered usage stats', () => {
  test('championsRegForDate maps Champions regulation dates', async () => {
    const regMod = await import(pathToFileURL(REGULATIONS_SCRIPT).href) as {
      championsRegForDate: (date?: string) => {vgcFormat: string; code: string};
    };
    expect(regMod.championsRegForDate('2026-05-01').vgcFormat).toBe('gen9championsvgc2026regma');
    expect(regMod.championsRegForDate('2026-07-01').vgcFormat).toBe('gen9championsvgc2026regmb');
    expect(regMod.championsRegForDate('2026-10-01').vgcFormat).toBe('gen9championsvgc2026regmc');
    expect(regMod.championsRegForDate('2026-12-06').vgcFormat).toBe('gen9championsvgc2026regmd');
  });

  test('championsFormatForCode formats Champions regulation codes', async () => {
    const regMod = await import(pathToFileURL(REGULATIONS_SCRIPT).href) as {
      championsFormatForCode: (code: string, kind: 'vgc' | 'bss') => string;
    };
    expect(regMod.championsFormatForCode('me', 'vgc')).toBe('gen9championsvgc2026regme');
  });

  test('loadLayeredUsageStats fills missing new-regulation species from prior stats', async () => {
    const cleanMod = await import(pathToFileURL(CLEAN_TEAMS_SCRIPT).href) as {
      loadLayeredUsageStats: (
        format: string,
        options: {smogonDir?: string; cacheDir?: string; noFetch?: boolean}
      ) => Promise<Map<string, {usage: number}>>;
    };
    const tmpDir = makeTempDir('pkmn-layered-stats-');
    try {
      const statsDir = path.join(tmpDir, 'smogon', 'data', 'stats');
      fs.mkdirSync(statsDir, {recursive: true});
      fs.writeFileSync(path.join(statsDir, 'gen9championsvgc2026regmd.json'), JSON.stringify({
        pokemon: {
          Heatran: {usage: {raw: 0.42}},
          Incineroar: {usage: {raw: 0.61}},
        },
      }));
      fs.writeFileSync(path.join(statsDir, 'gen9championsvgc2026.json'), JSON.stringify({
        pokemon: {
          Incineroar: {usage: {raw: 0.99}},
          Armarouge: {usage: {raw: 0.25}},
        },
      }));
      const merged = await cleanMod.loadLayeredUsageStats('gen9championsvgc2026regmd', {
        smogonDir: path.join(tmpDir, 'smogon'),
        cacheDir: path.join(tmpDir, 'cache'),
        noFetch: true,
      });
      expect(merged.get('heatran')?.usage).toBe(0.42);
      expect(merged.get('incineroar')?.usage).toBe(0.61);
      expect(merged.get('armarouge')?.usage).toBe(0.25);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});
