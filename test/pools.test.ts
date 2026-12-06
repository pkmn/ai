import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as dbMod from '../db';
import * as serverTeams from '../server/teams';
import * as util from '../static/util';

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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('runtime pools resolution', () => {
  test('resolvePoolDir maps vgc.bot entries under runtime poolsDir', () => {
    expect(dbMod.resolvePoolDir('vgc.bot/gen9championsvgc2026regmc', '/var/lib/pkmn/pools'))
      .toBe('/var/lib/pkmn/pools/vgc.bot/gen9championsvgc2026regmc');
  });

  test('resolvePoolDir maps static teams entries relative to repo root', () => {
    expect(dbMod.resolvePoolDir('teams/teams/gen9championsvgc2026regmc', '/var/lib/pkmn/pools'))
      .toBe(util.root('teams/teams/gen9championsvgc2026regmc'));
  });

  test('vgcBotFormatForPoolDir extracts format from relative vgc.bot paths', () => {
    expect(dbMod.vgcBotFormatForPoolDir('vgc.bot/gen9championsvgc2026regmc'))
      .toBe('gen9championsvgc2026regmc');
  });

  test('vgcBotFormatForPoolDir extracts format from absolute vgc.bot paths', () => {
    expect(dbMod.vgcBotFormatForPoolDir('/var/lib/pkmn/pools/vgc.bot/gen9championsvgc2026regmd/'))
      .toBe('gen9championsvgc2026regmd');
    expect(dbMod.vgcBotFormatForPoolDir('/home/pkmn/ai/teams/teams/gen9championsvgc2026regmc'))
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
        '    - teams/teams/gen9championsvgc2026regmc',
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
});
