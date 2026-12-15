import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {Database} from '../db';
import {LADDERS_FILE, SIM_VERSION, parseLaddersYaml} from '../db/ladders';
import * as protocol from '../server/protocol';
import * as sim from '../server/sim';
import * as teams from '../server/teams';
import {root} from '../static/util';
import {runPkmnCli} from '../tools/pkmn';

const tempDirs: string[] = [];
const sharedTempDirs: string[] = [];
const CUSTOM_SIM_VERSION = '0.99.1-custom';

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

afterAll(async () => {
  await sim.closeAllWorkers();
  while (sharedTempDirs.length > 0) {
    const dir = sharedTempDirs.pop()!;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

describe('multi-version @pkmn/sim support', () => {
  test('teams/package.json exact-pins @pkmn sim packages to the same version', () => {
    const pkg = JSON.parse(
      fs.readFileSync(root('teams', 'package.json'), 'utf8')
    ) as {dependencies: Record<string, string>};
    const pinned = pkg.dependencies['@pkmn/sim'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
    for (const dep of ['@pkmn/dex', '@pkmn/mods', '@pkmn/randoms', '@pkmn/sim']) {
      expect(pkg.dependencies[dep]).toBe(pinned);
    }
  });

  test('parseLaddersYaml defaults omitted version to SIM_VERSION', () => {
    const parsed = parseLaddersYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
`);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].version).toBe(SIM_VERSION);
  });

  test('config/ladders.yml pins explicit versions for active ladders', () => {
    const raw = fs.readFileSync(LADDERS_FILE, 'utf8');
    const parsed = parseLaddersYaml(raw);
    expect(parsed.length).toBeGreaterThan(0);
    for (const entry of parsed) {
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+/);
    }
  });

  test('parseLaddersYaml rejects malformed version strings', () => {
    expect(() => parseLaddersYaml(`
- name: RBY
  format: gen1ou
  version: ../bad
  id: gen1ou20261109
  team: harvested
`)).toThrow(/Invalid version/);
  });

  test('db.rotateLadder assigns new version while preserving archived version', () => {
    const db = new Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  teams: 20
`, 1_760_000_000);
      const vgc = db.getLadder('gen9championsvgc2026regmc');
      expect(vgc?.version).toBe('0.11.0');

      const rotated = db.rotateLadder({
        oldLadderId: 'gen9championsvgc2026regmc',
        archivedName: 'VGC Reg M-C',
        next: {
          id: 'gen9championsvgc2026regmd',
          format: 'gen9championsvgc2026regmd',
          version: '0.12.0',
        },
        now: 1_760_000_100,
      });
      expect(rotated.oldLadder.version).toBe('0.11.0');
      expect(rotated.newLadder?.version).toBe('0.12.0');
    } finally {
      db.close();
    }
  });

  test('runs isolated workers concurrently for different @pkmn/sim directories', async () => {
    const testSimDir = root('sim', '0.99.0-test');
    tempDirs.push(testSimDir);
    const simPkgDir = path.join(testSimDir, 'node_modules', '@pkmn', 'sim');
    fs.mkdirSync(simPkgDir, {recursive: true});
    fs.writeFileSync(path.join(testSimDir, 'package.json'), JSON.stringify({name: 'sim-test'}));
    fs.writeFileSync(
      path.join(simPkgDir, 'package.json'),
      JSON.stringify({name: '@pkmn/sim', version: '0.99.0-test', main: 'index.js'})
    );
    fs.writeFileSync(
      path.join(simPkgDir, 'index.js'),
      [
        'exports.Dex = {',
        '  mod() {},',
        '  formats: { extend() {}, get(id) { return {exists: true, id, team: false}; } },',
        '};',
        'exports.Teams = {',
        '  setGeneratorFactory() {},',
        '  generate() { return []; },',
        '  pack() { return ""; },',
        '};',
        'exports.BattleStreams = { BattleStream: class {}, getPlayerStreams() { return {}; } };',
      ].join('\n')
    );

    const [defaultVer, customVer] = await Promise.all([
      sim.getWorkerSimVersion(SIM_VERSION),
      sim.getWorkerSimVersion('0.99.0-test'),
    ]);
    expect(defaultVer).toBe(SIM_VERSION);
    expect(customVer).toBe('0.99.0-test');

    const resolved = await sim.resolveArenaFormatId('gen9ou', SIM_VERSION);
    expect(resolved).toBe('gen9ou');
  });

  test('validateTeam resolves formats containing custom rules after @@@', async () => {
    const ouTeam =
      'Pikachu||lightball|static|thunderbolt,surf,voltswitch,protect|Timid|,,4,252,,252|||||';
    const ouRes = await sim.validateTeam('gen9ou@@@Force Open Team Sheets', ouTeam, SIM_VERSION);
    expect(ouRes.problems).toBeUndefined();
    expect(ouRes.packed).toBeTruthy();

    const vgcFormat = await sim.resolveArenaFormatId(
      'gen9championsvgc2026regmc@@@Open Team Sheets,Best of = 3',
      SIM_VERSION
    );
    expect(vgcFormat).toContain('@@@');
    const vgcRes = await sim.validateTeam(vgcFormat, ouTeam, SIM_VERSION);
    expect(vgcRes.problems).toBeDefined();
  });

  test('pkmn install-sim runs before opening the central SQLite database', async () => {
    await expect(runPkmnCli(['install-sim'])).rejects.toThrow(/Usage: pkmn install-sim/);
  });

  function installCustomFormatSim(version: string, formatNames: string[], dirs = tempDirs) {
    const testSimDir = root('sim', version);
    dirs.push(testSimDir);
    const simPkgDir = path.join(testSimDir, 'node_modules', '@pkmn', 'sim');
    fs.mkdirSync(simPkgDir, {recursive: true});
    fs.writeFileSync(path.join(testSimDir, 'package.json'), JSON.stringify({name: 'sim-custom'}));
    fs.writeFileSync(
      path.join(simPkgDir, 'package.json'),
      JSON.stringify({name: '@pkmn/sim', version, main: 'index.js'})
    );
    const rootSimEntry = JSON.stringify(root('node_modules', '@pkmn', 'sim'));
    const formatsJson = JSON.stringify(
      formatNames.map(name => ({name, mod: 'gen9', ruleset: ['Standard']}))
    );
    fs.writeFileSync(
      path.join(simPkgDir, 'index.js'),
      [
        `const realSim = require(${rootSimEntry});`,
        `realSim.Dex.formats.extend(${formatsJson});`,
        'module.exports = realSim;',
      ].join('\n')
    );
  }

  beforeAll(() => {
    installCustomFormatSim(
      CUSTOM_SIM_VERSION,
      ['[Gen 9] Future OU', '[Gen 9] Harvest Future'],
      sharedTempDirs
    );
  });

  const SAMPLE_TEAM_A = [
    'Zapdos @ Heavy-Duty Boots',
    'Ability: Static',
    'EVs: 252 HP / 252 Def / 4 Spe',
    'Bold Nature',
    '- Volt Switch',
    '- Roost',
    '- Hurricane',
    '- Discharge',
    '',
    'Alomomola @ Heavy-Duty Boots',
    'Ability: Regenerator',
    'EVs: 252 HP / 252 Def / 4 SpD',
    'Impish Nature',
    '- Wish',
    '- Protect',
    '- Flip Turn',
    '- Scald',
    '',
    'Blissey @ Heavy-Duty Boots',
    'Ability: Natural Cure',
    'EVs: 252 HP / 252 Def / 4 SpD',
    'Bold Nature',
    '- Soft-Boiled',
    '- Seismic Toss',
    '- Stealth Rock',
    '- Calm Mind',
    '',
    'Clefable @ Leftovers',
    'Ability: Magic Guard',
    'EVs: 252 HP / 252 Def / 4 SpD',
    'Bold Nature',
    '- Moonblast',
    '- Moonlight',
    '- Stealth Rock',
    '- Knock Off',
    '',
    'Dondozo @ Leftovers',
    'Ability: Unaware',
    'EVs: 252 HP / 252 Def / 4 SpD',
    'Impish Nature',
    '- Waterfall',
    '- Rest',
    '- Sleep Talk',
    '- Curse',
    '',
    'Garganacl @ Leftovers',
    'Ability: Purifying Salt',
    'EVs: 252 HP / 4 Def / 252 SpD',
    'Careful Nature',
    '- Salt Cure',
    '- Recover',
    '- Protect',
    '- Iron Defense',
  ].join('\n');

  const SAMPLE_TEAM_B = [
    'Tyranitar @ Smooth Rock',
    'Ability: Sand Stream',
    'EVs: 252 HP / 4 Def / 252 SpD',
    'Careful Nature',
    '- Knock Off',
    '- Stone Edge',
    '- Stealth Rock',
    '- Thunder Wave',
    '',
    'Excadrill @ Leftovers',
    'Ability: Sand Rush',
    'EVs: 252 Atk / 4 SpD / 252 Spe',
    'Jolly Nature',
    '- Earthquake',
    '- Iron Head',
    '- Rapid Spin',
    '- Swords Dance',
    '',
    'Corviknight @ Rocky Helmet',
    'Ability: Pressure',
    'EVs: 252 HP / 252 Def / 4 SpD',
    'Impish Nature',
    '- Brave Bird',
    '- Roost',
    '- Defog',
    '- U-turn',
    '',
    'Slowking-Galar @ Heavy-Duty Boots',
    'Ability: Regenerator',
    'EVs: 252 HP / 4 Def / 252 SpD',
    'Sassy Nature',
    '- Future Sight',
    '- Sludge Bomb',
    '- Chilly Reception',
    '- Flamethrower',
    '',
    'Dragapult @ Choice Specs',
    'Ability: Infiltrator',
    'EVs: 252 SpA / 4 SpD / 252 Spe',
    'Timid Nature',
    '- Draco Meteor',
    '- Shadow Ball',
    '- Flamethrower',
    '- U-turn',
    '',
    'Kingambit @ Black Glasses',
    'Ability: Supreme Overlord',
    'EVs: 252 Atk / 4 Def / 252 Spe',
    'Adamant Nature',
    '- Sucker Punch',
    '- Kowtow Cleave',
    '- Iron Head',
    '- Swords Dance',
  ].join('\n');

  test('validateCompetitorTeamsIncrementalForVersion validates custom worker formats', async () => {
    const first = await teams.validateCompetitorTeamsIncrementalForVersion(
      SAMPLE_TEAM_A,
      {format: 'gen9futureou', pools: [], teams: 2},
      [],
      CUSTOM_SIM_VERSION
    );
    expect(first.rejections).toEqual([]);
    expect(first.newlySavedCount).toBe(1);
    expect(first.allSaved).toHaveLength(1);
    // Canonicalized order puts Alomomola first (sorted alphabetically for Gen 5+)
    expect(first.allSaved[0].startsWith('Alomomola|')).toBe(true);

    // Re-pasting the same uncanonicalized export matches the saved canonical packed team
    const second = await teams.validateCompetitorTeamsIncrementalForVersion(
      `${SAMPLE_TEAM_A}\n\n===\n\n${SAMPLE_TEAM_B}`,
      {format: 'gen9futureou', pools: [], teams: 2},
      first.allSaved,
      CUSTOM_SIM_VERSION
    );
    expect(second.rejections).toEqual([]);
    expect(second.newlySavedCount).toBe(1);
    expect(second.complete).toBe(true);
  });

  test('pkmn upload-ladder-teams validates harvested teams against ladder version', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-harvest-ver-'));
    tempDirs.push(tmpDir);
    const teamsFile = path.join(tmpDir, 'teams.txt');
    fs.writeFileSync(teamsFile, `=== [gen9harvestfuture] A ===\n\n${SAMPLE_TEAM_A}\n\n` +
      `=== [gen9harvestfuture] B ===\n\n${SAMPLE_TEAM_B}\n`);

    const db = new Database(':memory:');
    try {
      db.syncLadders(LADDERS_FILE, 1_760_000_000);
      db.rotateLadder({
        oldLadderId: 'gen9ou20261109',
        archivedName: 'SV Old',
        next: {
          id: 'gen9harvestfuture20261109',
          format: 'gen9harvestfuture',
          version: CUSTOM_SIM_VERSION,
          team: 'harvested',
        },
        now: 1_760_000_100,
      });
      await runPkmnCli(['upload-ladder-teams', 'gen9harvestfuture20261109', teamsFile], {
        db,
        log: () => undefined,
      });
      const stored = db.getLadderTeams('gen9harvestfuture20261109');
      expect(stored).toHaveLength(2);
      expect(stored[0].startsWith('Alomomola|')).toBe(true);
    } finally {
      db.close();
    }
  });

  test('sim-worker surfaces BattleStream write rejections on battle streams', async () => {
    const ver = '0.99.3-write-err';
    const testSimDir = root('sim', ver);
    tempDirs.push(testSimDir);
    const simPkgDir = path.join(testSimDir, 'node_modules', '@pkmn', 'sim');
    fs.mkdirSync(simPkgDir, {recursive: true});
    fs.writeFileSync(path.join(testSimDir, 'package.json'), JSON.stringify({name: 'sim-write'}));
    fs.writeFileSync(
      path.join(simPkgDir, 'package.json'),
      JSON.stringify({name: '@pkmn/sim', version: ver, main: 'index.js'})
    );
    fs.writeFileSync(
      path.join(simPkgDir, 'index.js'),
      [
        'const wait = () => ({',
        '  async *[Symbol.asyncIterator]() { await new Promise(() => {}); },',
        '});',
        'exports.Dex = {',
        '  mod() {},',
        '  formats: { extend() {}, get(id) { return {exists: true, id}; } },',
        '};',
        'exports.Teams = {',
        '  setGeneratorFactory() {},',
        '  generate() { return []; },',
        '  pack() { return ""; },',
        '};',
        'exports.BattleStreams = {',
        '  BattleStream: class {',
        '    write() { return Promise.reject(new Error("write explosion")); }',
        '    destroy() {}',
        '  },',
        '  getPlayerStreams() { return { p1: wait(), p2: wait(), omniscient: wait() }; },',
        '};',
      ].join('\n')
    );

    const battle = sim.createBattle(ver);
    const readOmni = (async () => {
      for await (const chunk of battle.streams.omniscient) {
        void chunk;
      }
    })();
    await battle.write('>start');
    await expect(readOmni).rejects.toThrow(/write explosion/);
  });

  test('sim callRpc rejects when a worker exceeds its RPC timeout', async () => {
    const ver = '0.99.4-rpc-hang';
    const testSimDir = root('sim', ver);
    tempDirs.push(testSimDir);
    const simPkgDir = path.join(testSimDir, 'node_modules', '@pkmn', 'sim');
    fs.mkdirSync(simPkgDir, {recursive: true});
    fs.writeFileSync(path.join(testSimDir, 'package.json'), JSON.stringify({name: 'sim-hang'}));
    fs.writeFileSync(
      path.join(simPkgDir, 'package.json'),
      JSON.stringify({name: '@pkmn/sim', version: ver, main: 'index.js'})
    );
    fs.writeFileSync(
      path.join(simPkgDir, 'index.js'),
      [
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);',
        'exports.Dex = {',
        '  mod() {},',
        '  formats: { extend() {}, get(id) { return {exists: true, id}; } },',
        '};',
        'exports.Teams = {',
        '  setGeneratorFactory() {},',
        '  generate() { return []; },',
        '  pack() { return ""; },',
        '};',
        'exports.BattleStreams = { BattleStream: class {}, getPlayerStreams() { return {}; } };',
      ].join('\n')
    );

    await expect(sim.getWorkerSimVersion(ver, 30)).rejects.toThrow(/timed out after 30ms/);
  });

  test('createBattle executes a complete battle inside a custom-version worker', async () => {
    const battle = sim.createBattle(CUSTOM_SIM_VERSION);
    const drive = async (side: 'p1' | 'p2', stream: AsyncIterable<string>) => {
      for await (const chunk of stream) {
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('|request|')) continue;
          const json = line.slice('|request|'.length).trim();
          if (!json) continue;
          const req = JSON.parse(json) as {wait?: boolean};
          if (!req.wait) await battle.write(`>${side} default`);
        }
      }
    };
    const omni = (async () => {
      for await (const chunk of battle.streams.omniscient) void chunk;
    })();
    const t1 = 'Pikachu||lightball|static|thunderbolt|Timid|,,4,252,,252|||||';
    const t2 = 'Charmander|||blaze|ember|Timid|,,4,252,,252|||||';
    const start = JSON.stringify({formatid: 'gen9customgame', seed: [1, 2, 3, 4]});
    await battle.write(`>start ${start}`);
    await battle.write(`>player p1 ${JSON.stringify({name: 'A', team: t1})}`);
    await battle.write(`>player p2 ${JSON.stringify({name: 'B', team: t2})}`);
    await Promise.all([omni, drive('p1', battle.streams.p1), drive('p2', battle.streams.p2)]);
    expect(battle.getLog().some(l => l.startsWith('|win|'))).toBe(true);
    await battle.destroy();
  });

  test('createBattle delivers player requests in the same microtask batch as omniscient updates',
    async () => {
      const battle = sim.createBattle();
      let p1SawReq = false;
      let p2SawReq = false;
      let bothReadyAtNextTick = false;

      const watchPlayer = async (stream: AsyncIterable<string>, onReq: () => void) => {
        for await (const chunk of stream) {
          if (chunk.includes('|request|')) onReq();
        }
      };
      const watchOmni = (async () => {
        for await (const chunk of battle.streams.omniscient) {
          if (chunk.includes('|teampreview')) {
            await new Promise<void>(resolve => process.nextTick(resolve));
            bothReadyAtNextTick = p1SawReq && p2SawReq;
          }
        }
      })();

      const p1Task = watchPlayer(battle.streams.p1, () => {
        p1SawReq = true;
      });
      const p2Task = watchPlayer(battle.streams.p2, () => {
        p2SawReq = true;
      });

      const t1 = 'Pikachu||lightball|static|thunderbolt|Timid|,,4,252,,252|||||';
      const t2 = 'Charmander|||blaze|ember|Timid|,,4,252,,252|||||';
      const start = JSON.stringify({formatid: 'gen9customgame', seed: [1, 2, 3, 4]});
      await battle.write(`>start ${start}`);
      await battle.write(`>player p1 ${JSON.stringify({name: 'A', team: t1})}`);
      await battle.write(`>player p2 ${JSON.stringify({name: 'B', team: t2})}`);
      await battle.destroy();
      await Promise.all([watchOmni, p1Task, p2Task]);

      expect(bothReadyAtNextTick).toBe(true);
    });

  test('createBattle preserves |split| directives in live logs before battle end', async () => {
    const battle = sim.createBattle();
    let liveChunks = '';
    let liveLogAtTurn1: string[] = [];
    const watchOmni = (async () => {
      for await (const chunk of battle.streams.omniscient) {
        liveChunks += `${chunk}\n`;
        if (chunk.includes('|turn|1')) {
          liveLogAtTurn1 = battle.getLog().slice();
          await battle.destroy();
        }
      }
    })();
    const drain = async (stream: AsyncIterable<string>) => {
      for await (const chunk of stream) void chunk;
    };

    const start = JSON.stringify({formatid: 'gen9randombattle', seed: [1, 2, 3, 4]});
    await battle.write(`>start ${start}`);
    await battle.write(`>player p1 ${JSON.stringify({name: 'A'})}`);
    await battle.write(`>player p2 ${JSON.stringify({name: 'B'})}`);
    await Promise.all([watchOmni, drain(battle.streams.p1), drain(battle.streams.p2)]);

    expect(liveChunks).toContain('|split|p1');
    expect(liveChunks).toContain('|split|p2');
    expect(liveLogAtTurn1).toContain('|split|p1');
    expect(liveLogAtTurn1).toContain('|split|p2');

    const {p1Lines, p2Lines} = protocol.extractPerspectiveLogs(liveLogAtTurn1);
    expect(p1Lines.some(l => l.startsWith('|switch|p2a:') && l.endsWith('|100/100'))).toBe(true);
    expect(p2Lines.some(l => l.startsWith('|switch|p1a:') && l.endsWith('|100/100'))).toBe(true);
    expect(p1Lines.some(l => l.startsWith('|switch|p1a:') && !l.endsWith('|100/100'))).toBe(true);
    expect(p2Lines.some(l => l.startsWith('|switch|p2a:') && !l.endsWith('|100/100'))).toBe(true);
  });

  test('sampleSmokePair samples valid pair for custom sim version while skipping illegal files',
    async () => {
      const samplesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-sample-ver-'));
      tempDirs.push(samplesRoot);
      const formatDir = path.join(samplesRoot, 'gen9futureou');
      fs.mkdirSync(formatDir, {recursive: true});
      fs.writeFileSync(path.join(formatDir, '01-illegal'), SAMPLE_TEAM_A.replace(
        '- Hurricane',
        '- Roar of Time'
      ), 'utf8');
      fs.writeFileSync(
        path.join(formatDir, '02-short'),
        SAMPLE_TEAM_A.split('\n\n').slice(0, 5).join('\n\n'),
        'utf8'
      );
      fs.writeFileSync(path.join(formatDir, '.hidden'), SAMPLE_TEAM_A, 'utf8');
      fs.writeFileSync(path.join(formatDir, 'README.md'), '# Sample teams\n', 'utf8');
      fs.writeFileSync(path.join(formatDir, 'valid-a'), SAMPLE_TEAM_A, 'utf8');
      fs.writeFileSync(path.join(formatDir, 'valid-b'), SAMPLE_TEAM_B, 'utf8');

      // Deterministic RNG `() => 0` forces sampling to visit `01-illegal` and `02-short` first
      // before landing on `valid-a` and `valid-b`.
      const pair = await teams.sampleSmokePair(
        'gen9futureou',
        () => 0,
        CUSTOM_SIM_VERSION,
        samplesRoot
      );
      expect(pair.t1Packed).not.toBe(pair.t2Packed);
      expect(pair.t1Packed.startsWith('Alomomola|') || pair.t2Packed.startsWith('Alomomola|'))
        .toBe(true);
    });

  test('validateHarvestedTeams round-trips >18-char species cleanly under @pkmn/sets@8', () => {
    const teamWithSinistcha = SAMPLE_TEAM_B.replace(
      'Slowking-Galar @ Heavy-Duty Boots\nAbility: Regenerator\nEVs: 252 HP / 4 Def / 252 SpD\n' +
      'Sassy Nature\n- Future Sight\n- Sludge Bomb\n- Chilly Reception\n- Flamethrower',
      'Teacup (Sinistcha-Masterpiece) @ Leftovers\nAbility: Hospitality\n' +
      'EVs: 252 HP / 252 Def / 4 SpD\nBold Nature\n- Matcha Gotcha\n- Strength Sap\n' +
      '- Calm Mind\n- Shadow Ball'
    );
    const packed = teams.validateHarvestedTeams([SAMPLE_TEAM_A, teamWithSinistcha], 'gen9ou');
    expect(packed).toHaveLength(2);
    expect(packed[1]).toContain('Sinistcha-Masterpiece||');
    // Re-validating the already-canonicalized packed output must pass with zero nickname errors
    const roundTripped = teams.validateHarvestedTeams(packed, 'gen9ou');
    expect(roundTripped).toEqual(packed);
  });

  test('sampleSmokePair rejects when fewer than two legal sample teams exist', async () => {
    const samplesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-sample-empty-'));
    tempDirs.push(samplesRoot);
    const formatDir = path.join(samplesRoot, 'gen9futureou');
    fs.mkdirSync(formatDir, {recursive: true});
    fs.writeFileSync(path.join(formatDir, 'valid-only'), SAMPLE_TEAM_A, 'utf8');
    fs.writeFileSync(
      path.join(formatDir, 'illegal'),
      SAMPLE_TEAM_B.replace('- Brave Bird', '- Roar of Time'),
      'utf8'
    );

    await expect(
      teams.sampleSmokePair('gen9futureou', () => 0, CUSTOM_SIM_VERSION, samplesRoot)
    ).rejects.toThrow(/missing sample team pool/);
    await expect(
      teams.sampleSmokePair('@@@Custom', () => 0, CUSTOM_SIM_VERSION, samplesRoot)
    ).rejects.toThrow(/missing sample team pool/);
  });

  test('getTimerSettings resolves VGC Timer inside a custom-version worker', async () => {
    const timer = await sim.getTimerSettings('gen9championsvgc2026regmc', CUSTOM_SIM_VERSION);
    expect(timer).toMatchObject({
      startingSeconds: 420,
      graceSeconds: 90,
      addPerTurnSeconds: 0,
      maxPerTurnSeconds: 55,
      maxFirstTurnSeconds: 90,
      timeoutAutoChoose: true,
    });
  });
});
