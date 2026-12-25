import * as champions from '@pkmn/mods/champions';
import * as sim from '@pkmn/sim';
import sharp from 'sharp';

import type * as db from '../db';
import * as arena from '../server/arena';
import type * as ratings from '../server/ratings';
import * as teams from '../server/teams';
import * as tournaments from '../server/tournaments';
import {toID} from '../static/util';

const CHAMPIONS_SIM_DEX = sim.Dex.mod('champions', champions as unknown as sim.ModData);
export function stepMulberry32(state: number): {nextState: number; unit: number} {
  const nextState = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(nextState ^ (nextState >>> 15), 1 | nextState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return {nextState, unit};
}

export function createRng(rngSeed = 20261110): (max: number) => number {
  let state = rngSeed >>> 0;
  return (max: number): number => {
    if (max <= 1) return 0;
    const step = stepMulberry32(state);
    state = step.nextState;
    return Math.min(max - 1, Math.floor(step.unit * max));
  };
}

export const LEGAL_VGC_SPECIES = [
  'Archaludon', 'Farigiraf', 'Garchomp', 'Golisopod', 'Incineroar', 'Politoed',
  'Indeedee-F', 'Annihilape', 'Arcanine-Hisui', 'Meowstic-F', 'Torkoal', 'Raichu',
  'Basculegion', 'Gholdengo', 'Rillaboom', 'Staraptor', 'Volcarona', 'Salamence',
  'Kingambit', 'Sneasler', 'Sylveon', 'Delphox', 'Metagross', 'Gengar',
  'Altaria', 'Milotic', 'Tsareena', 'Sableye', 'Dragonite', 'Pelipper', 'Grimmsnarl',
];

const VGC_ITEMS = [
  'Leftovers', 'Sitrus Berry', 'Choice Scarf', 'Focus Sash', 'Life Orb', 'Lum Berry',
];

// `(31, 6, 1)` Singer difference set: every pair of cyclic 6-subsets shares at most 1 species,
// guaranteeing pairwise team distance `D >= 5.0 >= 1.30` across any 20-team subset.
const SINGER_31_OFFSETS = [0, 1, 3, 8, 12, 18];

const legalMovesCache = new Map<string, string[]>();

function getLegalChampionsMoves(speciesName: string): string[] {
  const cached = legalMovesCache.get(speciesName);
  if (cached) return cached;
  const sp = CHAMPIONS_SIM_DEX.species.get(speciesName);
  const learnset = CHAMPIONS_SIM_DEX.species.getLearnsetData(sp.id).learnset ?? {};
  const moves: string[] = [];
  for (const moveId of Object.keys(learnset)) {
    const move = CHAMPIONS_SIM_DEX.moves.get(moveId);
    if (move.exists && !move.isNonstandard && !move.isZ && !move.isMax) {
      moves.push(move.name);
      if (moves.length === 4) break;
    }
  }
  legalMovesCache.set(speciesName, moves);
  return moves;
}

export function generateValidVgcTeams(count = 20, agentOffset = 0): string[] {
  const out: string[] = [];
  const evTier = Math.floor(agentOffset / VGC_ITEMS.length) % 31;
  const evLine = `EVs: ${32 - evTier} HP / ${2 + evTier} Def / 32 Spe`;
  for (let i = 0; i < count; i++) {
    const base = (i + agentOffset * 7) % LEGAL_VGC_SPECIES.length;
    const blocks = SINGER_31_OFFSETS.map((off, slot) => {
      const sp = CHAMPIONS_SIM_DEX.species.get(
        LEGAL_VGC_SPECIES[(base + off) % LEGAL_VGC_SPECIES.length]
      );
      const item = VGC_ITEMS[(slot + agentOffset) % VGC_ITEMS.length];
      const moves = getLegalChampionsMoves(sp.name);
      return [
        `${sp.name} @ ${item}`,
        `Ability: ${sp.abilities['0']}`,
        'Level: 50',
        // Champions Stat Points: max 32 per stat, max 66 total across all 6 stats.
        evLine,
        'Timid Nature',
        ...moves.map(m => `- ${m}`),
      ].join('\n');
    });
    out.push(blocks.join('\n\n'));
  }
  return out;
}

const harvestedTeamsCache = new Map<string, string[]>();
const HARVESTED_ITEMS = [
  'Leftovers', 'Choice Scarf', 'Heavy-Duty Boots', 'Life Orb', 'Focus Sash', 'Lum Berry',
  'Sitrus Berry', 'Choice Specs', 'Choice Band', 'Rocky Helmet',
];

export function generateValidHarvestedTeams(formatId: string, count = 4): string[] {
  const format = toID(formatId);
  const cacheKey = `${format}:${count}`;
  const cached = harvestedTeamsCache.get(cacheKey);
  if (cached) return cached;

  const dex = sim.Dex.forFormat(format);
  const validator = new sim.TeamValidator(format);
  const validItems = dex.gen >= 2
    ? HARVESTED_ITEMS.filter(name => {
      const it = dex.items.get(name);
      return it.exists && !it.isNonstandard && it.gen <= dex.gen;
    })
    : [];
  const defaultItem = validItems[0] ?? '';
  const legalSets: sim.PokemonSet[] = [];
  const targetPoolSize = Math.max(12, count * 6);

  for (const sp of dex.species.all()) {
    if (!sp.exists || sp.isNonstandard || sp.gen > dex.gen || sp.nfe || sp.forme) continue;
    if (validator.ruleTable.isBannedSpecies(sp)) continue;
    const ability = dex.gen >= 3 ? sp.abilities['0'] : '';
    const learnset = dex.species.getLearnsetData(sp.id).learnset ?? {};
    const orderedMoveIds = Object.keys(learnset).sort((a, b) => {
      const ma = dex.moves.get(a);
      const mb = dex.moves.get(b);
      const aSafe = ma.category !== 'Status' && !ma.ohko ? 0 : 1;
      const bSafe = mb.category !== 'Status' && !mb.ohko ? 0 : 1;
      return aSafe - bSafe;
    });
    const moves: string[] = [];

    for (const moveId of orderedMoveIds) {
      const mv = dex.moves.get(moveId);
      if (!mv.exists || mv.isNonstandard || mv.gen > dex.gen || mv.isZ || mv.isMax) continue;
      const candidate: sim.PokemonSet = {
        name: '',
        species: sp.name,
        item: defaultItem,
        ability,
        moves: [...moves, mv.name],
        nature: dex.gen >= 3 ? 'Serious' : '',
        gender: '',
        evs: {hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0},
        ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
        level: validator.ruleTable.maxLevel ?? 100,
      };
      if (!validator.validateSet(structuredClone(candidate), {})) {
        moves.push(mv.name);
        if (moves.length === 4) break;
      }
    }

    if (moves.length === 0) continue;
    legalSets.push({
      name: '',
      species: sp.name,
      item: defaultItem,
      ability,
      moves,
      nature: dex.gen >= 3 ? 'Serious' : '',
      gender: '',
      evs: {hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0},
      ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
      level: validator.ruleTable.maxLevel ?? 100,
    });
    if (legalSets.length >= targetPoolSize) break;
  }

  if (legalSets.length < 7) {
    throw new Error(`Could not synthesize enough legal sets for harvested format "${formatId}".`);
  }

  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const start = (i * 5) % legalSets.length;
    const team: sim.PokemonSet[] = [];
    for (let slot = 0; slot < 6; slot++) {
      const base = legalSets[(start + slot) % legalSets.length];
      team.push({
        ...structuredClone(base),
        item: validItems.length > 0 ? validItems[slot % validItems.length] : '',
      });
    }
    const problems = validator.validateTeam(structuredClone(team));
    if (problems?.length) {
      throw new Error(
        `Synthetic harvested team #${i + 1} failed ${formatId} validation: ${problems.join('; ')}`
      );
    }
    out.push(sim.Teams.export(team).trim());
  }

  teams.validateHarvestedTeams(out, format);
  harvestedTeamsCache.set(cacheKey, out);
  return out;
}

export const ZERO_ERROR_PNG_BASE64 = [
  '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',
].join('');

export async function generateAvatarPng(slug: string): Promise<Buffer> {
  if (slug === '0-error') {
    return Buffer.from(ZERO_ERROR_PNG_BASE64, 'base64');
  }
  let hash = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    hash = Math.imul(hash ^ slug.charCodeAt(i), 16777619) >>> 0;
  }
  const fg = [80 + (hash & 0x9f), 80 + ((hash >>> 8) & 0x9f), 80 + ((hash >>> 16) & 0x9f)];
  const bg = [24, 28, 36];
  const size = 32;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const gy = Math.floor(y / 4);
    for (let x = 0; x < size; x++) {
      const gx = Math.floor(x / 4);
      const mirrorX = gx < 4 ? gx : 7 - gx;
      const bitIdx = (gy * 4 + mirrorX) % 31;
      const on = gy > 0 && gy < 7 && mirrorX > 0 && ((hash >>> bitIdx) & 1) === 1;
      const col = on ? fg : bg;
      const px = (y * size + x) * 4;
      rgba[px] = col[0];
      rgba[px + 1] = col[1];
      rgba[px + 2] = col[2];
      rgba[px + 3] = 255;
    }
  }
  return sharp(rgba, {raw: {width: size, height: size, channels: 4}}).png().toBuffer();
}

export function sha256OfTag(tag: string): string {
  const hex = Buffer.from(tag, 'utf8').toString('hex');
  return hex.repeat(Math.ceil(64 / hex.length)).slice(0, 64);
}

export const PACKED_FORMAT_TEAMS: Record<string, string[][]> = {
  gen9ou: [
    ['Great Tusk', 'Kingambit', 'Gholdengo', 'Dragapult', 'Ogerpon-Wellspring', 'Gliscor'],
    ['Zamazenta', 'Darkrai', 'Ting-Lu', 'Raging Bolt', 'Hatterene', 'Samurott-Hisui'],
    ['Dragapult', 'Kingambit', 'Great Tusk', 'Slowking-Galar', 'Corviknight', 'Kyurem'],
    ['Gliscor', 'Gholdengo', 'Ting-Lu', 'Iron Valiant', 'Cinderace', 'Primarina'],
  ],
  gen9championsvgc2026regmc: [
    ['Incineroar', 'Rillaboom', 'Archaludon', 'Pelipper', 'Basculegion', 'Farigiraf'],
    ['Garchomp', 'Staraptor', 'Gholdengo', 'Kingambit', 'Sneasler', 'Milotic'],
    ['Dragonite', 'Arcanine-Hisui', 'Politoed', 'Grimmsnarl', 'Sylveon', 'Metagross'],
    ['Volcarona', 'Salamence', 'Tsareena', 'Sableye', 'Raichu', 'Torkoal'],
  ],
  gen1ou: [
    ['Tauros', 'Snorlax', 'Chansey', 'Exeggutor', 'Alakazam', 'Starmie'],
    ['Tauros', 'Snorlax', 'Chansey', 'Rhydon', 'Zapdos', 'Gengar'],
  ],
  gen3ou: [
    ['Tyranitar', 'Swampert', 'Skarmory', 'Blissey', 'Gengar', 'Salamence'],
    ['Tyranitar', 'Metagross', 'Zapdos', 'Celebi', 'Dugtrio', 'Suicune'],
  ],
};

const MOCK_TERA_TYPES = ['Fire', 'Water', 'Grass', 'Ghost', 'Fairy', 'Steel', 'Dragon', 'Dark'];
const MOCK_NATURES = ['Adamant', 'Modest', 'Timid', 'Jolly', 'Careful', 'Bold'];
const CLASSIC_ITEMS = ['Leftovers', 'Lum Berry', 'Sitrus Berry', 'Choice Band', 'Salac Berry'];

function getEraMoves(gen: number, speciesName: string): string[] {
  const dex = sim.Dex.forGen(gen);
  const sp = dex.species.get(speciesName);
  const learnset = dex.species.getLearnsetData(sp.id).learnset ?? {};
  const moves: string[] = [];
  for (const [moveId, sources] of Object.entries(learnset)) {
    if (!sources.some(src => Number(src[0]) <= gen)) continue;
    const move = dex.moves.get(moveId);
    if (move.exists && move.gen <= gen && !move.isNonstandard && !move.isZ && !move.isMax) {
      moves.push(move.name);
      if (moves.length >= 4) break;
    }
  }
  return moves;
}

export function samplePackedTournamentTeam(format: string, index: number): string {
  const list = PACKED_FORMAT_TEAMS[format] ?? PACKED_FORMAT_TEAMS.gen9ou;
  const species = list[index % list.length];
  const gen = parseFormatGen(format);
  const isChampions = format.includes('champions');
  const isVgc = format.includes('vgc');
  const dex = isChampions ? CHAMPIONS_SIM_DEX : sim.Dex.forGen(gen);
  const items = gen >= 4 ? VGC_ITEMS : CLASSIC_ITEMS;
  const level = isVgc ? '50' : '';
  return species.map((n, slot) => {
    const sp = dex.species.get(n);
    const item = gen >= 2 ? items[(slot + index) % items.length] : '';
    const ability = gen >= 3 ? (sp.abilities['0'] || '') : '';
    const moves = (isChampions
      ? getLegalChampionsMoves(sp.name || n)
      : getEraMoves(gen, sp.name || n)).slice(0, 4).join(',');
    const nature = gen >= 3 ? MOCK_NATURES[(slot + index) % MOCK_NATURES.length] : '';
    const evs = isChampions ? '32,,2,,32,' : gen >= 3 ? '252,,4,,252,' : '';
    const ivs = gen >= 3 && (nature === 'Modest' || nature === 'Timid') ? ',0,,,,' : '';
    const tera = gen >= 9 && !isChampions
      ? `,,,,,${MOCK_TERA_TYPES[(slot + index) % MOCK_TERA_TYPES.length]}`
      : '';
    return [
      '',
      n,
      item,
      ability,
      moves,
      nature,
      evs,
      '',
      ivs,
      '',
      level,
      tera,
    ].join('|');
  }).join(']');
}

export function parseFormatGen(format: string): number {
  const m = /^gen(\d+)/i.exec(format);
  return m ? Number(m[1]) : 9;
}

export function buildPreStartTeamLines(
  isRandom: boolean,
  gen: number,
  p1Mons: readonly string[],
  p2Mons: readonly string[]
): string[] {
  if (isRandom) return [];
  if (gen < 5) {
    return [
      `|teamsize|p1|${Math.min(6, p1Mons.length) || 6}`,
      `|teamsize|p2|${Math.min(6, p2Mons.length) || 6}`,
    ];
  }
  return [
    ...p1Mons.slice(0, 6).map(sp => `|poke|p1|${sp}|`),
    ...p2Mons.slice(0, 6).map(sp => `|poke|p2|${sp}|`),
    '|teampreview',
  ];
}

export function buildSampleSidePokemon(
  slot: 'p1' | 'p2',
  mons: string[],
  isRandom: boolean,
  gen = 9
) {
  const list = (mons.length > 0 ? mons : [slot === 'p1' ? 'Great Tusk' : 'Dragapult']).slice(0, 6);
  const moves = gen === 1
    ? ['bodyslam', 'hyperbeam', 'earthquake', 'rest']
    : gen < 4
      ? ['protect', 'bodyslam', 'earthquake', 'rest']
      : ['protect', 'uturn', 'earthquake', 'knockoff'];
  const ability = gen < 3 ? '' : gen < 9 ? 'intimidate' : 'protosynthesis';
  const item = gen < 2 ? '' : 'leftovers';
  return list.map((sp, idx) => ({
    ident: `${slot}: ${sp}`,
    details: isRandom ? `${sp}, L80` : sp,
    condition: '260/260',
    active: idx === 0,
    stats: {atk: 210, def: 195, spa: 170, spd: gen === 1 ? 170 : 175, spe: 205},
    moves,
    baseAbility: ability,
    item,
    pokeball: 'pokeball',
    ability,
    commanding: false,
    reviving: false,
    ...(gen >= 9 ? {teraType: 'Steel', terastallized: ''} : {}),
  }));
}

export function buildMockFinishedGamePokemon(
  format: string,
  outcome: ratings.GameOutcome,
  endReason: string,
  salt: number
): {p1: arena.PokemonHealth[]; p2: arena.PokemonHealth[]} {
  const size = format.toLowerCase().includes('vgc') ? 4 : 6;
  const hpPool: ReadonlyArray<readonly [number, number]> = [
    [250, 250],
    [186, 240],
    [142, 220],
    [101, 201],
    [98, 220],
    [64, 210],
    [36, 200],
    [21, 195],
  ];
  const makeSide = (aliveCount: number, offset: number): arena.PokemonHealth[] => {
    const mons: arena.PokemonHealth[] = [];
    const clamped = Math.max(0, Math.min(size, aliveCount));
    for (let i = 0; i < clamped; i++) {
      const [hp, maxhp] = hpPool[(Math.abs(salt) + offset + i * 3) % hpPool.length];
      mons.push(arena.computePokemonHealth(hp, maxhp, format));
    }
    while (mons.length < size) {
      mons.push({percent: 0, color: 'fainted'});
    }
    return mons;
  };

  if (outcome === 'T') {
    const p1Alive = 1 + (Math.abs(salt) % Math.min(2, size));
    const p2Alive = 1 + (Math.abs(salt + 1) % Math.min(2, size));
    return {p1: makeSide(p1Alive, 1), p2: makeSide(p2Alive, 4)};
  }

  const isFault = endReason !== 'win' && endReason !== 'normal';
  const winnerAlive = isFault
    ? Math.min(size, 2 + (Math.abs(salt) % Math.max(1, size - 1)))
    : 1 + (Math.abs(salt) % Math.min(4, size));
  const loserAlive = isFault
    ? Math.min(size, 1 + (Math.abs(salt >> 2) % Math.max(1, size - 1)))
    : 0;

  return outcome === 'W'
    ? {p1: makeSide(winnerAlive, 0), p2: makeSide(loserAlive, 5)}
    : {p1: makeSide(loserAlive, 2), p2: makeSide(winnerAlive, 3)};
}

export function mockCalibrationProfile(slug: string): {power: number; noise: number} | undefined {
  if (slug === 'pokerus') return undefined;
  let hash = 0;
  for (let i = 0; i < slug.length; i++) hash = ((hash * 31) + slug.charCodeAt(i)) >>> 0;
  const u = (hash % 1000) / 999;
  return {
    power: 0.8 + u * 1.3,
    noise: 0.05 + u * 0.20,
  };
}

export function buildMockGameWinHistory(opts: {
  format: string;
  turns: number;
  outcome: ratings.GameOutcome;
  endReason: string;
  salt: number;
  coarse: boolean;
  p1Slug: string;
  p2Slug: string;
}): arena.WinHistoryPoint[] | undefined {
  const {format, turns, outcome, endReason, salt, coarse, p1Slug, p2Slug} = opts;
  if (turns <= 0) return undefined;
  const p1Prof = mockCalibrationProfile(p1Slug);
  const p2Prof = mockCalibrationProfile(p2Slug);
  if (!p1Prof && !p2Prof) return undefined;
  const lowerFmt = format.toLowerCase();
  const hasPreview = !lowerFmt.includes('random') &&
    (lowerFmt.includes('vgc') || lowerFmt.includes('gen9'));
  const startTurn = hasPreview ? 0 : 1;
  const isFault = endReason !== 'win' && endReason !== 'normal';
  const target = outcome === 'T'
    ? 0.5
    : isFault
      ? (outcome === 'W' ? 0.56 : 0.44)
      : (outcome === 'W' ? 0.94 : 0.06);
  const clamp = (v: number) => Math.max(0.01, Math.min(0.99, v));
  const round = (v: number) => (coarse ? Math.round(v * 100) / 100 : Math.round(v * 1000) / 1000);
  const points: arena.WinHistoryPoint[] = [];
  const span = Math.max(1, turns - startTurn);
  for (let turn = startTurn; turn <= turns; turn++) {
    const progress = (turn - startTurn) / span;
    const sharedWave =
      Math.sin((turn + salt * 1.7) * 0.65) * 0.12 * (1 - progress * 0.6) +
      Math.cos((turn * 0.35) + salt) * 0.05 * (1 - progress * 0.4);
    const point: arena.WinHistoryPoint = {turn};
    if (p1Prof) {
      const err = Math.sin(turn * 1.3 + salt * 2.1) * p1Prof.noise * (1 - progress * 0.35);
      point.p1 = round(clamp(0.5 + (target - 0.5) * Math.pow(progress, p1Prof.power) +
        sharedWave + err));
      if (!coarse) {
        point.p1Depth = 6 + ((turn + salt) % 4);
        point.p1Nodes = 80_000 + Math.round(((turn * 19_000 + salt * 7_100) % 140_000));
        point.p1Nps = 68_000 + Math.round(((turn * 7_300 + salt * 4_100) % 45_000));
      }
    }
    if (p2Prof) {
      const err = Math.cos(turn * 1.1 + salt * 2.7) * p2Prof.noise * (1 - progress * 0.35);
      point.p2 = round(clamp(0.5 + ((1 - target) - 0.5) * Math.pow(progress, p2Prof.power) -
        sharedWave + err));
      if (!coarse) {
        point.p2Depth = 5 + ((turn + salt * 2) % 3);
        point.p2Nodes = 32_000 + Math.round(((turn * 11_000 + salt * 5_300) % 75_000));
        point.p2Nps = 41_000 + Math.round(((turn * 5_900 + salt * 3_700) % 32_000));
      }
    }
    points.push(point);
  }
  return points;
}

export function buildShowdownTournamentLog(opts: {
  format: string;
  p1Name: string;
  p2Name: string;
  p1TeamPacked: string;
  p2TeamPacked: string;
  outcome: 'W' | 'L' | 'T';
}): string {
  const isDoubles = opts.format.includes('vgc') || opts.format.includes('doubles');
  const isRandom = opts.format.includes('random');
  const gen = parseFormatGen(opts.format);
  const tier = isDoubles
    ? '[Gen 9 Champions] VGC 2026 Reg M-C'
    : isRandom
      ? `[Gen ${gen}] Random Battle`
      : `[Gen ${gen}] OU`;
  const dex = isDoubles ? CHAMPIONS_SIM_DEX : sim.Dex;
  const p1Mons = tournaments.parsePackedTeamSpecies(opts.p1TeamPacked)
    .map(s => dex.species.get(s).name || s);
  const p2Mons = tournaments.parsePackedTeamSpecies(opts.p2TeamPacked)
    .map(s => dex.species.get(s).name || s);
  const lead1 = p1Mons[0] ?? 'Great Tusk';
  const lead2 = p2Mons[0] ?? 'Dragapult';
  const move1 = gen === 1 ? 'Rest' : 'Protect';
  const move2 = gen < 4 ? 'Body Slam' : 'U-turn';
  const lines = [
    `|player|p1|${opts.p1Name}|1`,
    `|player|p2|${opts.p2Name}|2`,
    `|gametype|${isDoubles ? 'doubles' : 'singles'}`,
    `|gen|${gen}`,
    `|tier|${tier}`,
    ...buildPreStartTeamLines(isRandom, gen, p1Mons, p2Mons),
    '|start',
    '|split|p1',
    `|switch|p1a: ${lead1}|${lead1}|260/260`,
    `|switch|p1a: ${lead1}|${lead1}|100/100`,
    '|split|p2',
    `|switch|p2a: ${lead2}|${lead2}|245/245`,
    `|switch|p2a: ${lead2}|${lead2}|100/100`,
    '|turn|1',
    '|ai|p1|{"win":0.54,"depth":6,"seldepth":14,"nodes":118400,"nps":84000}',
    '|ai|p2|{"win":0.48,"nodes":24600,"nps":49000}',
    `|move|p1a: ${lead1}|${move1}|p1a: ${lead1}`,
    `|move|p2a: ${lead2}|${move2}|p1a: ${lead1}`,
    '|turn|2',
    `|ai|p1|{"win":${opts.outcome === 'L' ? 0.24 : 0.78},"depth":7,` +
      '"seldepth":17,"nodes":184200,"nps":96000}',
    `|ai|p2|{"win":${opts.outcome === 'L' ? 0.79 : 0.21},"nodes":36800,"nps":54000}`,
  ];
  if (opts.outcome === 'T') {
    lines.push('|tie');
  } else {
    const winner = opts.outcome === 'W' ? opts.p1Name : opts.p2Name;
    const loserLead = opts.outcome === 'W' ? `p2a: ${lead2}` : `p1a: ${lead1}`;
    lines.push(`|-damage|${loserLead}|0 fnt`, `|faint|${loserLead}`, `|win|${winner}`);
  }
  return `${lines.join('\n')}\n`;
}

export const LIVE_DECISION_INTERVAL_MILLIS = 1000;
export const LIVE_DECISION_JITTER_RATIO = 0.5;
export const READY_GRACE_SECONDS = 60;

export function formatHasTeamPreview(format: string): boolean {
  const lower = format.toLowerCase();
  return !lower.includes('random') && parseFormatGen(format) >= 5;
}

export function sampleRealisticGameTurns(
  format: string,
  outcome: ratings.GameOutcome,
  nextInt: (max: number) => number
): number {
  if (outcome === 'T') return 100;
  const lower = format.toLowerCase();
  if (lower.includes('vgc') || lower.includes('doubles')) {
    return 6 + nextInt(9);
  }
  if (lower.includes('random')) {
    return 18 + nextInt(18);
  }
  if (lower.startsWith('gen9')) {
    return 18 + nextInt(28);
  }
  return 22 + nextInt(31);
}

export interface SimMon {
  species: string;
  maxHp: number;
  hp: number;
  moves: string[];
  activeSlot?: 'a' | 'b';
  fainted: boolean;
}

export interface LiveGamePlayerSim {
  bankSeconds: number;
  initMillis: number;
  teamPreviewMillis?: number;
  lastTurnMillis: number;
  totalTurnMillis: number;
  turnCount: number;
  ram: number;
  targetRam: number;
  cpuCores: number;
  gpuPercent?: number;
  teamLabel?: string;
}

export interface LiveGameSeatSim {
  name: string;
  mons: SimMon[];
  koTurns: Map<number, number>;
}

export interface LiveGameSim {
  game: number;
  swapped: boolean;
  includesInit: boolean;
  format: string;
  isDoubles: boolean;
  isRandom: boolean;
  gen: number;
  hasPreview: boolean;
  isPublicLive: boolean;
  outcome: ratings.GameOutcome;
  endReason: string;
  totalTurns: number;
  phase: arena.LivePhase;
  turn: number;
  stepInTurn: 0 | 1;
  resolvedTurn: number;
  finished: boolean;
  durationMillis: number;
  seats: {p1: LiveGameSeatSim; p2: LiveGameSeatSim};
  lines: string[];
  p1Lines: string[];
  p2Lines: string[];
  extractedLineCount: number;
  fullWinHistory?: arena.WinHistoryPoint[];
  p1: LiveGamePlayerSim;
  p2: LiveGamePlayerSim;
}

export interface CompletedSimGame {
  gameNumber: number;
  includesInit: boolean;
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis: number;
  p1: LiveGamePlayerSim;
  p2: LiveGamePlayerSim;
  p1Pokemon: arena.PokemonHealth[];
  p2Pokemon: arena.PokemonHealth[];
  winHistory?: arena.WinHistoryPoint[];
  log?: string;
}

export interface ActiveLivePlayerSim {
  versionId: number;
  agentId: number;
  slug: string;
  name: string;
  version: string;
  ram: number;
  cpuCores: number;
  gpuPercent?: number;
  teamPacked: string;
  teamLabel?: string;
}

export interface PlannedSimGame {
  outcome: ratings.GameOutcome;
  endReason: string;
  totalTurns: number;
}

export interface ActiveLiveSim {
  ladder: db.LadderRow;
  matchSeq: number;
  matchId: string;
  startedAt: number;
  pick?: ratings.MatchPickBreakdown;
  p1: ActiveLivePlayerSim;
  p2: ActiveLivePlayerSim;
  plannedGames: PlannedSimGame[];
  summaries: arena.LiveGameSummary[];
  completedGames: CompletedSimGame[];
  current: LiveGameSim;
}

export function scheduleKoTurns(
  koCount: number,
  totalTurns: number,
  endsOnFinalTurn: boolean,
  nextInt: (max: number) => number
): Map<number, number> {
  const map = new Map<number, number>();
  if (koCount <= 0 || totalTurns <= 0) return map;
  const maxEarlier = endsOnFinalTurn ? Math.max(1, totalTurns - 1) : totalTurns;
  const earlierCount = endsOnFinalTurn ? koCount - 1 : koCount;
  for (let i = 0; i < earlierCount; i++) {
    const ideal = Math.round(((i + 1) * maxEarlier) / (earlierCount + 1));
    const jitter = nextInt(3) - 1;
    const turn = Math.max(1, Math.min(maxEarlier, ideal + jitter));
    map.set(turn, (map.get(turn) ?? 0) + 1);
  }
  if (endsOnFinalTurn) {
    map.set(totalTurns, (map.get(totalTurns) ?? 0) + 1);
  }
  return map;
}

export function buildSimMons(
  format: string,
  teamPacked: string,
  battleSize: number,
  activeCount: number
): SimMon[] {
  const isChampions = format.toLowerCase().includes('champions');
  const gen = parseFormatGen(format);
  const dex = isChampions ? CHAMPIONS_SIM_DEX : sim.Dex.forGen(gen);
  const parsed = tournaments.parsePackedTeamSpecies(teamPacked)
    .map(s => dex.species.get(s).name || s);
  const fallback = PACKED_FORMAT_TEAMS.gen9ou[0];
  const mons: SimMon[] = [];
  for (let i = 0; i < battleSize; i++) {
    const species = parsed[i] ?? fallback[i % fallback.length];
    const moves = (isChampions
      ? getLegalChampionsMoves(species)
      : getEraMoves(gen, species)).slice(0, 4);
    const safeMoves = moves.length > 0
      ? moves
      : [gen === 1 ? 'Body Slam' : 'Earthquake', gen === 1 ? 'Hyper Beam' : 'Protect'];
    const maxHp = 210 + ((i * 19 + species.length * 7) % 85);
    mons.push({
      species,
      maxHp,
      hp: maxHp,
      moves: safeMoves,
      activeSlot: i < activeCount ? (i === 0 ? 'a' : 'b') : undefined,
      fainted: false,
    });
  }
  return mons;
}

export function simMonsToHealth(
  mons: readonly SimMon[],
  format: string,
  inPreBattle: boolean,
  finished: boolean
): arena.PokemonHealth[] {
  if (inPreBattle) {
    return Array.from({length: 6}, () => ({percent: 100, color: 'green' as const}));
  }
  const active: arena.PokemonHealth[] = [];
  const aliveBench: arena.PokemonHealth[] = [];
  const fainted: arena.PokemonHealth[] = [];
  for (const mon of mons) {
    if (mon.fainted || mon.hp <= 0) {
      fainted.push({percent: 0, color: 'fainted'});
    } else {
      const h = arena.computePokemonHealth(mon.hp, mon.maxHp, format);
      if (mon.activeSlot && !finished) active.push(h);
      else aliveBench.push(h);
    }
  }
  return [...active, ...aliveBench, ...fainted];
}

export function simMonsToViewerPokemon(
  slot: 'p1' | 'p2',
  mons: readonly SimMon[],
  isRandom: boolean,
  isDoubles: boolean,
  gen: number
) {
  const ability = gen < 3 ? '' : gen < 9 ? 'intimidate' : 'protosynthesis';
  const item = gen < 2 ? '' : 'leftovers';
  return mons.map(mon => ({
    ident: `${slot}: ${mon.species}`,
    details: isRandom ? `${mon.species}, L80` : isDoubles ? `${mon.species}, L50` : mon.species,
    condition: mon.fainted || mon.hp <= 0 ? '0 fnt' : `${mon.hp}/${mon.maxHp}`,
    active: Boolean(mon.activeSlot),
    stats: {atk: 210, def: 195, spa: 170, spd: gen === 1 ? 170 : 175, spe: 205},
    moves: mon.moves.map(toID),
    baseAbility: ability,
    item,
    pokeball: 'pokeball',
    ability,
    commanding: false,
    reviving: false,
    ...(gen >= 9 ? {teraType: 'Steel', terastallized: ''} : {}),
  }));
}

export function buildSimLogPreamble(game: LiveGameSim): string[] {
  const tier = game.isDoubles
    ? '[Gen 9 Champions] VGC 2026 Reg M-C'
    : game.isRandom
      ? `[Gen ${game.gen}] Random Battle`
      : `[Gen ${game.gen}] OU`;
  const p1Species = game.seats.p1.mons.map(m => m.species);
  const p2Species = game.seats.p2.mons.map(m => m.species);
  return [
    `|player|p1|${game.seats.p1.name}|1`,
    `|player|p2|${game.seats.p2.name}|2`,
    `|gametype|${game.isDoubles ? 'doubles' : 'singles'}`,
    `|gen|${game.gen}`,
    `|tier|${tier}`,
    ...buildPreStartTeamLines(game.isRandom, game.gen, p1Species, p2Species),
  ];
}

export function buildSimLogStartLines(game: LiveGameSim): string[] {
  const detailsFor = (species: string) =>
    game.isRandom ? `${species}, L80` : game.isDoubles ? `${species}, L50` : species;
  const out = ['|start'];
  for (const [slot, mons] of [['p1', game.seats.p1.mons], ['p2', game.seats.p2.mons]] as const) {
    for (const mon of mons) {
      if (!mon.activeSlot) continue;
      const ident = `${slot}${mon.activeSlot}: ${mon.species}`;
      const details = detailsFor(mon.species);
      out.push(
        `|split|${slot}`,
        `|switch|${ident}|${details}|${mon.hp}/${mon.maxHp}`,
        `|switch|${ident}|${details}|100/100`
      );
    }
  }
  out.push('|turn|1');
  return out;
}

export function buildSimAiLogLines(game: LiveGameSim, turn: number): string[] {
  const pt = game.fullWinHistory?.find(p => p.turn === turn);
  if (!pt) return [];
  const seat1Win = game.swapped ? pt.p2 : pt.p1;
  const seat2Win = game.swapped ? pt.p1 : pt.p2;
  const seat1Depth = game.swapped ? pt.p2Depth : pt.p1Depth;
  const seat2Depth = game.swapped ? pt.p1Depth : pt.p2Depth;
  const seat1Nodes = game.swapped ? pt.p2Nodes : pt.p1Nodes;
  const seat2Nodes = game.swapped ? pt.p1Nodes : pt.p2Nodes;
  const seat1Nps = game.swapped ? pt.p2Nps : pt.p1Nps;
  const seat2Nps = game.swapped ? pt.p1Nps : pt.p2Nps;
  const out: string[] = [];
  if (seat1Win !== undefined) {
    const info: arena.PublicAgentInfo = {
      win: seat1Win,
      ...(seat1Depth !== undefined ? {depth: seat1Depth} : {}),
      ...(seat1Nodes !== undefined ? {nodes: seat1Nodes} : {}),
      ...(seat1Nps !== undefined ? {nps: seat1Nps} : {}),
    };
    out.push(`|ai|p1|${JSON.stringify(info)}`);
  }
  if (seat2Win !== undefined) {
    const info: arena.PublicAgentInfo = {
      win: seat2Win,
      ...(seat2Depth !== undefined ? {depth: seat2Depth} : {}),
      ...(seat2Nodes !== undefined ? {nodes: seat2Nodes} : {}),
      ...(seat2Nps !== undefined ? {nps: seat2Nps} : {}),
    };
    out.push(`|ai|p2|${JSON.stringify(info)}`);
  }
  return out;
}

export function resolveSimTurn(
  game: LiveGameSim,
  turn: number,
  nextInt: (max: number) => number
) {
  const detailsFor = (species: string) =>
    game.isRandom ? `${species}, L80` : game.isDoubles ? `${species}, L50` : species;
  const turnLines: string[] = buildSimAiLogLines(game, turn);

  const sides: Array<{
    slot: 'p1' | 'p2';
    oppSlot: 'p1' | 'p2';
    mons: SimMon[];
    oppMons: SimMon[];
    oppKos: number;
  }> = [
    {
      slot: 'p1',
      oppSlot: 'p2',
      mons: game.seats.p1.mons,
      oppMons: game.seats.p2.mons,
      oppKos: game.seats.p2.koTurns.get(turn) ?? 0,
    },
    {
      slot: 'p2',
      oppSlot: 'p1',
      mons: game.seats.p2.mons,
      oppMons: game.seats.p1.mons,
      oppKos: game.seats.p1.koTurns.get(turn) ?? 0,
    },
  ];

  for (const side of sides) {
    const attackers = side.mons.filter(m => !m.fainted && m.activeSlot);
    let remainingKos = side.oppKos;
    for (const attacker of attackers) {
      const oppActives = side.oppMons.filter(m => !m.fainted && m.activeSlot);
      if (oppActives.length === 0) break;
      const target = oppActives.slice().sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp))[0];
      const move = attacker.moves[(turn + nextInt(attacker.moves.length)) % attacker.moves.length];
      const atkIdent = `${side.slot}${attacker.activeSlot}: ${attacker.species}`;
      const defIdent = `${side.oppSlot}${target.activeSlot}: ${target.species}`;
      turnLines.push(`|move|${atkIdent}|${move}|${defIdent}`);

      if (remainingKos > 0) {
        remainingKos--;
        target.hp = 0;
        target.fainted = true;
        const freedSlot = target.activeSlot;
        target.activeSlot = undefined;
        turnLines.push(`|-damage|${defIdent}|0 fnt`, `|faint|${defIdent}`);
        const replacement = side.oppMons.find(m => !m.fainted && !m.activeSlot);
        if (replacement && freedSlot) {
          replacement.activeSlot = freedSlot;
          const repIdent = `${side.oppSlot}${freedSlot}: ${replacement.species}`;
          const details = detailsFor(replacement.species);
          const pct = Math.max(1, Math.round((replacement.hp * 100) / replacement.maxHp));
          turnLines.push(
            `|split|${side.oppSlot}`,
            `|switch|${repIdent}|${details}|${replacement.hp}/${replacement.maxHp}`,
            `|switch|${repIdent}|${details}|${pct}/100`
          );
        }
      } else {
        const minHp = Math.max(1, Math.round(target.maxHp * 0.08));
        if (target.hp > minHp) {
          const dmgFrac = 0.14 + (nextInt(18) / 100);
          const dmg = Math.max(1, Math.round(target.maxHp * dmgFrac));
          target.hp = Math.max(minHp, target.hp - dmg);
          const pct = Math.max(1, Math.round((target.hp * 100) / target.maxHp));
          turnLines.push(
            `|split|${side.oppSlot}`,
            `|-damage|${defIdent}|${target.hp}/${target.maxHp}`,
            `|-damage|${defIdent}|${pct}/100`
          );
        }
      }
    }

    // Drain any remaining scheduled KOs for this turn (e.g. if multiple KOs landed on one turn).
    while (remainingKos > 0) {
      const oppActives = side.oppMons.filter(m => !m.fainted && m.activeSlot);
      const target = oppActives[0] ?? side.oppMons.find(m => !m.fainted);
      if (!target) break;
      remainingKos--;
      target.hp = 0;
      target.fainted = true;
      const freedSlot = target.activeSlot;
      target.activeSlot = undefined;
      if (freedSlot) {
        const defIdent = `${side.oppSlot}${freedSlot}: ${target.species}`;
        turnLines.push(`|-damage|${defIdent}|0 fnt`, `|faint|${defIdent}`);
        const replacement = side.oppMons.find(m => !m.fainted && !m.activeSlot);
        if (replacement) {
          replacement.activeSlot = freedSlot;
          const repIdent = `${side.oppSlot}${freedSlot}: ${replacement.species}`;
          const details = detailsFor(replacement.species);
          const pct = Math.max(1, Math.round((replacement.hp * 100) / replacement.maxHp));
          turnLines.push(
            `|split|${side.oppSlot}`,
            `|switch|${repIdent}|${details}|${replacement.hp}/${replacement.maxHp}`,
            `|switch|${repIdent}|${details}|${pct}/100`
          );
        }
      }
    }
  }

  if (turn < game.totalTurns) {
    turnLines.push(`|turn|${turn + 1}`);
  } else {
    const seat1Outcome: ratings.GameOutcome = game.swapped
      ? (game.outcome === 'W' ? 'L' : game.outcome === 'L' ? 'W' : 'T')
      : game.outcome;
    if (seat1Outcome === 'T') {
      turnLines.push('|tie');
    } else {
      turnLines.push(`|win|${seat1Outcome === 'W' ? game.seats.p1.name : game.seats.p2.name}`);
    }
  }

  game.lines.push(...turnLines);
  game.resolvedTurn = turn;
}

