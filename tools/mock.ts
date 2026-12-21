// Declarative Arena scenario runner, probabilistic simulator, and CLI (`npm run mock`).
//
// Executes declarative `.mock` lifecycle commands (from scenario files, `stdin`, or one-by-one CLI
// arguments) across both fast Direct DB/FS mode (`npm run mock -- seed`, `tools/shots.ts`) and Live
// HTTP Server mode (`--server <url>`, `test/e2e.test.ts`), sampling outcomes probabilistically
// from per-ladder expected ratings via the Generalized Davidson model.

import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import {parseArgs as parseNodeArgs} from 'util';
import * as zlib from 'zlib';

import * as champions from '@pkmn/mods/champions';
import * as sim from '@pkmn/sim';
import sharp from 'sharp';
import * as yaml from 'yaml';

import * as db from '../db';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as protocol from '../server/protocol';
import * as ratings from '../server/ratings';
import * as render from '../server/render';
import * as teams from '../server/teams';
import * as tournaments from '../server/tournaments';
import {renderPage as renderViewerPage} from '../server/viewer';
import * as wiki from '../server/wiki';
import {syncStaticLiveBanner} from '../static/build';
import {Project, reassignDeveloperInProjectsYaml} from '../static/projects';
import {escapeHtml, root, slugify, toID, writeFileAtomic} from '../static/util';

const CHAMPIONS_SIM_DEX = sim.Dex.mod('champions', champions as unknown as sim.ModData);

export const SCENARIOS_DIR = root('tools', 'scenarios');
export const SEED_SCENARIO = path.join(SCENARIOS_DIR, 'seed.mock');

function stepMulberry32(state: number): {nextState: number; unit: number} {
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

const ZERO_ERROR_PNG_BASE64 = [
  'iVBORw0KGgoAAAANSUhEUgAAAcAAAAHACAMAAAAC+0hBAAAAA3NCSVQICAjb4U/gAAAAD1BMVEVH',
  'cEz4+AAYGBj4CAj///9C4dAqAAAAAXRSTlMAQObYZgAAAAFiS0dEAIgFHUgAAAt7SURBVHic7d3b',
  'jhy3DoXhxN7v/8wbQUZAarnYPKoOM/+6q2qJpPS1L8aDOH/9dXN+f6W6/9dXJmeq9J+ao3sflwfA',
  'YwC8OAACeAiAFwdAAA8B8OIACOAhPw5wOr8ld8/z+DztogBM5mkXBWAyT7soAJN52kUBmMzTLgrA',
  'ZJ52UQAm87SLAlASvRBdF73A6R/kAZQA+PIA+PIA+PIA+PIA+PIA+PIA+PJE4ar1u4DW/rsB7+4f',
  'HgTA89zdPzwIgOe5u394EADPc3f/8CAAnufu/uFBADzP3f3DgwB4nrv7hwcB8Dx39/8j1kBTgFay',
  'df7+SveLUc3j4FYAjAVAAPcEwFgABHBPAIwFQAD3BMBYHgfoDTQ1cBVAwQGUAJgLgADOBsBcAARw',
  'NgDmAiCAswEwFwCLABZkdo7fkux+rVPdPxYAawEQwJkAWAuAAM4EwFoABHAmANbyGMCVKGT3ArL7',
  'Fa4L2M3UF2A8AMYCIIB7AmAsAAK4JwDGAiCAewJgLI8H1IuK7uv2nbqQ7Pz6hdB70Ln08+68YwEQ',
  'wFZfAJsBEMBWXwCbARDAVl8AmwHwJsDqBVg/CFcBvf7WRUTnjSZ7sfoL5jWX3o+ec2x+AI8BEEAA',
  'P62znqcCIIAAflpnPU8FQAAB/LTOep7KtwO0oKxkAXWO7vtuqnOve9o1lzsAgP8GQAAB7LzvBkAA',
  'Aey87wZAAAHsvO/mxwHqviyg1z97Dn2v83jzVQHXPj2PBZz9g+EOAOBxfbYvgADWAuD5+mxfAAGs',
  'BcDz9dm+AAJYC4Dn67N9XwtoHeQqwC58N978Huz2AQCM9QcQwD0DABjrDyCAewYAMNYfQAD3DABg',
  'rP9rAXX/1YBap7p/V1+9PwCdOtX9u/oCmDxHdf+uvgAmz1Hdv6svgMlzVPfv6gtg8hzV/bv6Apg8',
  'R3X/rr4AJs9R3b+r73ZAa5DoD/CaKJz23QWYnSfax4quX/cYXd8eTBtn6wB4DIDJOt15on0AlL4A',
  'Dg2mjbN1ADwGwGSd7jzRPgBKXwCHBtPG2ToAHrMdcPybsGmO7MWtZAF3/QXEqrtAx75YANbWA5ic',
  'A0BnkHahzXMA6AzSLrR5DgCdQdqFNs8BoDNIu9DmOQB0BmkX2jwHgMGBpuqND+jEmv+XE2+910ch',
  'rf0AOgEQwNP1Xh8AhwIggKfrvT4ADgVAAE/Xe30AHMqPBZyG0wN163kHne7n9Y328faPzQtgri+A',
  'yQDoBMBcXwCTAdAJgLm+ACYDoBMAc30fC7gLcqpetb73BYj20X5Wf+0X3VcOgLE+AA4HQGfAqbpT',
  '9ar1AWzWnapXrQ9gs+5UvWp9AJt1p+pV6wPYrDtVr1r/xwBO15uqq/+habb+FKD1rHNqv7+dVOcy',
  'B5yqB+DxPYDF+gAW6wF4fA9gsT6AxXoAHt8DWKwPYLEegMf32wG7F651VroXuKIXFK2b7a/19V7W',
  'HOu9Pus66/OxAHi+HkAAAfxvADQC4Pl6AAEE8L8B0AiA5+tfB9jdvwvQglvvvXNMAyqcrosCjwXA',
  '8/UAAgjgPwHQCYDn6wEEEMB/AqATAM/Xvw6w2uBqQH325un2t85lzWnNCyCAsQG7+wEE8BAAkwN2',
  '9wMI4CEAJgfs7gcQwEMADA7Y3W/V6V6gBbeerXmq/b0vhj5bcBbgOCSAsXkBLAZAJwDG5gWwGACd',
  'ABibF8BiAHQCYGzexwJOZfeA1gVO1VtRAD2XRgEVzHuuzj8eAAEM1beeu/VWAAQQwE/1reduvRUA',
  'AQTwU33ruVtvBUAAvwfgVZDV/R5gtI4HZ30h1ufVc4wHQABTfbr7AZQACGCqT3c/gBIAAUz16e4H',
  'UALgywFXdgNqn6v263p9XkAKqrAKWp1/WwAEMNXnqv0Abupz1X4AN/W5aj+Am/pctR/ATX2u2g/g',
  'pj5X7f9xgGvwqbp6Qes5+4XpwuvFe1B6H3qO6hzbAiCApwHwogAI4GkAvCgAAngaAC8KgA8DzDba',
  'Pdi6kP99JQvSBdQonILd/icNwM8BMBkAiwPuWp8NgMUBd63PBsDigLvWZwNgccBd67MBsDjgrvXZ',
  'AFgcMLpef9CdzhTgFKRVD0AjACYDYK0egEYATAbAWj0AjQCYDIC1egAaATCZKuAuyC7AbsB1X4/5',
  'zTuAuXoAOgEwGQBz9QB0AmAyAObqAegEwGQAzNX7NoBTg1sX/XTAFQt21xf8jwCYqwegBMBmAMzV',
  'A1ACYDMA5uoBKAGwGQBz9R4HWM2uC7IAsv2m10cBNdH+lwdAAA91ALw4AAJ4qAPgxQEQwEMdAC8O',
  'gC8BjF7wU+pn91t9LQALMDvnZQHwGAA31wdQAuAxAG6uD6AEwGMA3FwfQAmAx7wW0Hqe7vMUQIXU',
  'WHWy824PgACm+gA4HAABTPUBcDgAApjqA+BwALwZcOpC9L11EG+ftU7/YZ8q6BSgntNK937dAJhb',
  'D6Czz1oH4NCBrP36HkAAD+sAHDqQtV/fAwjgYR2AQwey9ut7AF8CqHWs56n5uvNW93uA670FByCA',
  'swey6ljPU/MBOHQgq471PDUfgEMHsupYz1PzATh0IKuO9Tw1H4BDB7LqWM9T8wE4dCCrjvU8NR+A',
  'xmD6PvoP0VgDbht4KN35LEgALwqAsh9AAC8NgLIfQAAvDYCyH0AAL823AdSBdJDoPt0/9Q+b6v6p',
  'i6jWseD02QOO3m96MABz+wB0AmByMABz+wB0AmByMABz+wB0AmByMABz+24H9ACy+/XzLqDVb6pe',
  'dw6FsP4gbJsbwN4cABbnnarXnQPA4rxT9bpzAFicd6pedw4Ai/NO1evOAWBx3ql63TkALM47Va87',
  'x+2AGusHcIXSgdaz7u8CWvurF7LrIhXSe78tANYCoDOPvgfQCIC1AOjMo+8BNAJgLQA68+h7AI0A',
  'WMvjAbv1pueq1rW+gNHoX3ToD+zW+l1fnD8C4OcAODQXgEYA/BwAh+YC0AiAnwPg0FwAGgHwcx4H',
  'qAfaDZc9yNQ81f5WFM4CnO5rFgYwFwCbdaoBMBgA9/Q1CwOYC4DNOtUAGAyAe/qahQHM5bGAmmw9',
  '7yDa11v3y0l2vu75tI4HuA1OGwBYqwOgEwCDgwBYqwOgEwCDgwBYqwOgEwCDgwBYq/MYQP0fLEYh',
  'NN6+6gVOAeoc1X0WoAbArwDoDARgbh+AAM4EwNo+AAGcCYC1fQACOJvqxWq8waf6ZLPAu/2t/Rac',
  'Bzx2QABjARBAACsBMBgAAdwSAIMBEMAt+baAOog1mA7eBboKcMHpX1R0Ab3PLdDeaQIDAfg5ABp9',
  'dgVAAA8B0OizKwACeAiARp9dARDAQx4PqO+rvzjtAq90f3GrvwCeBtR6Fpy+X6meyxxI3wN4DIAA',
  'ApgJgAAeAiCAAGYCIICHPA5QB9EG3Qu0+kTX7+o/BejVV8je9IHBAIztj9YHEMDcYADG9kfrAwhg',
  'bjAAY/uj9QEEMDcYgLH90frbAa2G6/O7AZ8avTcrCjh+fgBrAfDlAfDlAfDlAfDlAfDlAfDleSxg',
  't54F/hS47hy6X//iw6qv6/QPSjkA9vYDeHEAdAIggFsDoBMAAdwaAJ0A+HJAq370/Vuy5lcIvU/r',
  '8/FBAMwFQABnBwEwFwABnB0EwFwABHB2EABzeSzgFOj6gd6qdxXgL8lUXQtqPa9/WAjAZgAsBkAA',
  'RwJgMQACOBIAiwEQwJF8e0BrIOsfSI0CexcWPcjUF2kK0IOzPrfqdOcxBwPw8zwAAghgJAACeDoP',
  'gAACGAmAAJ7O8zhAb9Bd9afWXRUPSOe1PgfwpgAo9afWXRUApf7UuqsCoNSfWndVAJT6U+uuCoBS',
  'f2rdVQFQ6k+tuyqPB9QG3g/04wM481zd35trPVs/0Ovnmm2DARibaz0DGJwHwOBgAMbmWs8ABucB',
  'MDgYgLG51jOAwXkADA4GYGyu9bwL8P9Ro+bQ6QHyLQAAAABJRU5ErkJggg==',
].join('');

async function generateAvatarPng(slug: string): Promise<Buffer> {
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

function sha256OfTag(tag: string): string {
  const hex = Buffer.from(tag, 'utf8').toString('hex');
  return hex.repeat(Math.ceil(64 / hex.length)).slice(0, 64);
}

export interface Command {
  lineNumber: number;
  raw: string;
  tokens: string[];
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  'open-ladders',
  'pending',
  'disabled',
  'no-guild',
  'banned',
  'none',
  'pass',
  'fail',
  'all',
  'heartbeats',
  'logs',
  'archive',
  'off',
  'notified',
  'balanced',
  'help',
]);

export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '\'' | '"' | undefined;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '\'') {
      if (ch === '\'') {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === '\\' && i + 1 < line.length) {
        i++;
        const next = line[i];
        if (next === 'n') current += '\n';
        else if (next === 't') current += '\t';
        else if (next === 'r') current += '\r';
        else current += next;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes: `#` starts an inline comment when at start-of-token and followed by
    // whitespace or EOL (so tournament titles or anchors like `#1` remain ordinary tokens).
    if (ch === '#' && !inToken && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      break;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i++;
      current += line[i];
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new Error(`Unterminated ${quote} quote in mock command: ${line}`);
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

export function parseCommandTokens(
  tokens: string[],
  lineNumber = 1,
  raw = tokens.join(' ')
): Command {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const pushFlag = (key: string, val: string) => {
    const list = flags.get(key) ?? [];
    list.push(val);
    flags.set(key, list);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=');
      if (eq > 2) {
        pushFlag(tok.slice(2, eq), tok.slice(eq + 1));
      } else {
        const key = tok.slice(2);
        const next = tokens[i + 1];
        if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
          pushFlag(key, 'true');
        } else {
          pushFlag(key, next);
          i++;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return {lineNumber, raw, tokens, positional, flags};
}

export function parseScript(script: string): Command[] {
  const rawLines = script.replace(/\r\n/g, '\n').split('\n');
  const commands: Command[] = [];
  let acc = '';
  let startLine = 1;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx];
    const trimmed = raw.trim();
    if (!acc) {
      if (!trimmed || trimmed.startsWith('#')) continue;
      startLine = idx + 1;
    } else if (trimmed.startsWith('#')) {
      continue;
    }

    if (raw.endsWith('\\') && !raw.endsWith('\\\\')) {
      acc += `${raw.slice(0, -1)} `;
      continue;
    }
    acc += raw;
    const tokens = tokenize(acc);
    acc = '';
    if (tokens.length > 0) {
      commands.push(parseCommandTokens(tokens, startLine, tokens.join(' ')));
    }
  }

  if (acc.trim()) {
    const tokens = tokenize(acc);
    if (tokens.length > 0) {
      commands.push(parseCommandTokens(tokens, startLine, tokens.join(' ')));
    }
  }
  return commands;
}

function getFlag(cmd: Command, key: string): string | undefined {
  const vals = cmd.flags.get(key);
  return vals?.[vals.length - 1];
}

function hasFlag(cmd: Command, key: string): boolean {
  return cmd.flags.has(key);
}

export function parseDurationSeconds(spec: string): number {
  const m = /^([+-]?\d+(?:\.\d+)?)(ms|s|m|h|d|w)?$/i.exec(spec.trim());
  if (!m) {
    throw new Error(`Invalid duration "${spec}" (expected e.g. 30s, 10m, 2h, 14d)`);
  }
  const value = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  const mult =
    unit === 'ms' ? 0.001
    : unit === 's' ? 1
    : unit === 'm' ? 60
    : unit === 'h' ? 3600
    : unit === 'd' ? 86400
    : 7 * 86400;
  return Math.round(value * mult);
}

export function parseTimestampSpec(
  spec: string,
  currentNow: number,
  anchorNow: number
): number {
  const trimmed = spec.trim();
  if (trimmed === 'now') return anchorNow;
  if (trimmed.startsWith('now+') || trimmed.startsWith('now-')) {
    return anchorNow + parseDurationSeconds(trimmed.slice(3));
  }
  if (trimmed.startsWith('+') || trimmed.startsWith('-')) {
    return currentNow + parseDurationSeconds(trimmed);
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parsedMillis = Date.parse(trimmed);
  if (!Number.isNaN(parsedMillis)) {
    return Math.floor(parsedMillis / 1000);
  }
  throw new Error(`Invalid timestamp specification "${spec}"`);
}

function parseBytesSpec(spec: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(spec.trim());
  if (!m) throw new Error(`Invalid byte size "${spec}"`);
  const val = Number(m[1]);
  const unit = (m[2] ?? 'mb').toLowerCase();
  const mult =
    unit === 'b' ? 1
    : unit === 'kb' ? 1024
    : unit === 'gb' ? 1024 * 1024 * 1024
    : 1024 * 1024;
  return Math.round(val * mult);
}

// Berger round-robin circle method: partitions all K*(K-1)/2 unordered pairs into rounds where
// each entrant plays at most once per round.
function buildBergerPairings(count: number): Array<[number, number]> {
  if (count < 2) return [];
  const indices: number[] = [];
  for (let i = 0; i < count; i++) indices.push(i);
  if (count % 2 === 1) indices.push(-1);
  const n = indices.length;
  const half = n / 2;
  const out: Array<[number, number]> = [];
  const rot = indices.slice(1);
  for (let round = 0; round < n - 1; round++) {
    const circle = [indices[0], ...rot];
    for (let k = 0; k < half; k++) {
      const a = circle[k];
      const b = circle[n - 1 - k];
      if (a >= 0 && b >= 0) {
        out.push(round % 2 === 0 ? [a, b] : [b, a]);
      }
    }
    rot.unshift(rot.pop()!);
  }
  return out;
}

const PACKED_FORMAT_TEAMS: Record<string, string[][]> = {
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

function samplePackedTournamentTeam(format: string, index: number): string {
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

function parseFormatGen(format: string): number {
  const m = /^gen(\d+)/i.exec(format);
  return m ? Number(m[1]) : 9;
}

function buildPreStartTeamLines(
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

function buildSampleSidePokemon(slot: 'p1' | 'p2', mons: string[], isRandom: boolean, gen = 9) {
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

function buildMockFinishedGamePokemon(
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

function mockCalibrationProfile(slug: string): {power: number; noise: number} | undefined {
  if (slug === 'pokerus') return undefined;
  let hash = 0;
  for (let i = 0; i < slug.length; i++) hash = ((hash * 31) + slug.charCodeAt(i)) >>> 0;
  const u = (hash % 1000) / 999;
  return {
    power: 0.8 + u * 1.3,
    noise: 0.05 + u * 0.20,
  };
}

function buildMockGameWinHistory(opts: {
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

function buildShowdownTournamentLog(opts: {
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

const LIVE_DECISION_INTERVAL_MILLIS = 1000;
const LIVE_DECISION_JITTER_RATIO = 0.5;
const READY_GRACE_SECONDS = 60;

function formatHasTeamPreview(format: string): boolean {
  const lower = format.toLowerCase();
  return !lower.includes('random') && parseFormatGen(format) >= 5;
}

function sampleRealisticGameTurns(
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

interface SimMon {
  species: string;
  maxHp: number;
  hp: number;
  moves: string[];
  activeSlot?: 'a' | 'b';
  fainted: boolean;
}

interface LiveGamePlayerSim {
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

interface LiveGameSeatSim {
  name: string;
  mons: SimMon[];
  koTurns: Map<number, number>;
}

interface LiveGameSim {
  game: 1 | 2;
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

interface CompletedSimGame {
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

interface ActiveLivePlayerSim {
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

interface ActiveLiveSim {
  ladder: db.LadderRow;
  matchSeq: number;
  matchId: string;
  startedAt: number;
  pick?: ratings.MatchPickBreakdown;
  p1: ActiveLivePlayerSim;
  p2: ActiveLivePlayerSim;
  game2: {
    outcome: ratings.GameOutcome;
    endReason: string;
    totalTurns: number;
  };
  game1Summary?: arena.LiveGameSummary;
  game1Result?: CompletedSimGame;
  current: LiveGameSim;
}

function scheduleKoTurns(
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

function buildSimMons(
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

function simMonsToHealth(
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

function simMonsToViewerPokemon(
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

function buildSimLogPreamble(game: LiveGameSim): string[] {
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

function buildSimLogStartLines(game: LiveGameSim): string[] {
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

function buildSimAiLogLines(game: LiveGameSim, turn: number): string[] {
  const pt = game.fullWinHistory?.find(p => p.turn === turn);
  if (!pt) return [];
  const seat1Win = game.game === 2 ? pt.p2 : pt.p1;
  const seat2Win = game.game === 2 ? pt.p1 : pt.p2;
  const seat1Depth = game.game === 2 ? pt.p2Depth : pt.p1Depth;
  const seat2Depth = game.game === 2 ? pt.p1Depth : pt.p2Depth;
  const seat1Nodes = game.game === 2 ? pt.p2Nodes : pt.p1Nodes;
  const seat2Nodes = game.game === 2 ? pt.p1Nodes : pt.p2Nodes;
  const seat1Nps = game.game === 2 ? pt.p2Nps : pt.p1Nps;
  const seat2Nps = game.game === 2 ? pt.p1Nps : pt.p2Nps;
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

function resolveSimTurn(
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
    const seat1Outcome: ratings.GameOutcome = game.game === 2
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

export interface PendingSmokeConfig {
  status?: 'pass' | 'staged' | 'fail';
  error?: string;
  bytes?: number;
  durationMillis?: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  turnMillis?: number;
  ram?: number;
}

export interface State {
  rngState: number;
  now: number;
  anchorNow: number;
  matchSeq: number;
  heartbeatSeq: number;
  lastMatchNumberByLadder: Record<string, number>;
  smogonSeq: number;
  discordSeq: number;
  vgcOffsetSeq: number;
  vgcOffsetBySlug: Record<string, number>;
  expectedRatings: Record<string, number>;
  matchupBiases: Record<string, number>;
  pendingSmoke: Record<string, PendingSmokeConfig>;
  liveMatch?: arena.LiveMatch;
  liveStale?: boolean;
  tournamentBroadcast?: tournaments.LiveBroadcast;
  featuredBattleId?: string;
}

export interface Options {
  db: db.Database;
  mockDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  publicDir?: string;
  wikiDir?: string;
  laddersFile?: string;
  now?: number;
  seed?: number;
  serverUrl?: string;
  arenaSecret?: string;
  sessionSecret?: string;
  log?: (line: string) => void;
  onTimeChange?: (nowSeconds: number) => void;
  onCheckpoint?: (name: string, runner: Runner) => Promise<void> | void;
  onDiscordSync?: (runner: Runner) => Promise<void> | void;
  sleep?: (millis: number) => Promise<void>;
}

const ORGANIC_AGENT_POOL = [
  'BoltBeam',
  'ShowdownZero',
  'PorygonZ-RL',
  'Alabaster',
  'RegielekiNet',
  'TerastalMC',
  'PokeMCTS',
  'SmogonPPO',
  'StallBreaker',
  'FutureSight',
  'ChoiceBandit',
  'VictoryStar',
];

function createInitialState(now: number, rngSeed: number): State {
  return {
    rngState: rngSeed >>> 0,
    now,
    anchorNow: now,
    matchSeq: 0,
    heartbeatSeq: 0,
    lastMatchNumberByLadder: {},
    smogonSeq: 700000,
    discordSeq: 0,
    vgcOffsetSeq: 0,
    vgcOffsetBySlug: {},
    expectedRatings: {},
    matchupBiases: {},
    pendingSmoke: {},
    liveMatch: undefined,
    liveStale: false,
    tournamentBroadcast: undefined,
    featuredBattleId: undefined,
  };
}

export function buildMockSchedulerSnapshot(database: db.Database): arena.SchedulerSnapshot {
  const seq = database.getLadderMatchSequenceSummary();
  const hotVersionIds = new Set<number>();
  for (const ladder of database.getPlayableLadders()) {
    for (const e of database.getLeaderboardEntries(ladder.id)) {
      if ((e.role === 'champion' || e.role === 'challenger') && e.versionId % 3 !== 2) {
        hotVersionIds.add(e.versionId);
      }
    }
  }
  return {
    globalMatchCount: seq.globalMatchCount,
    lastMatchByLadder: seq.lastMatchByLadder,
    hotVersionIds: [...hotVersionIds],
    unavailableVersionIds: [],
  };
}

export class Runner {
  readonly db: db.Database;
  readonly staticDir: string;
  readonly avatarsDir: string;
  readonly projectsFile: string;
  readonly laddersFile: string;
  readonly publicDir?: string;
  readonly wikiDir?: string;
  readonly mockDir?: string;
  readonly stateFile?: string;
  private readonly baseStaticDir: string;
  private readonly baseLaddersFile: string;
  private readonly serverUrl?: string;
  private readonly arenaSecret?: string;
  private readonly arenaClient?: arena.Client;
  private readonly sessionSecret?: string;
  private readonly log: (line: string) => void;
  private readonly onTimeChange?: (nowSeconds: number) => void;
  private readonly onCheckpoint?: (name: string, runner: Runner) => Promise<void> | void;
  private readonly onDiscordSync?: (runner: Runner) => Promise<void> | void;
  private readonly customSleep?: (millis: number) => Promise<void>;
  private readonly devCookies: Map<string, string>;
  private readonly poolCache: Map<string, {key: string; pool: teams.CanonicalPoolEntry[]}>;
  state: State;

  constructor(options: Options) {
    this.db = options.db;
    this.mockDir = options.mockDir;
    this.baseStaticDir = root('static');
    this.baseLaddersFile = root('config', 'ladders.yml');
    this.staticDir = options.staticDir ?? (
      options.mockDir
        ? path.join(options.mockDir, 'static')
        : fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-static-'))
    );
    this.avatarsDir = options.avatarsDir ?? path.join(this.staticDir, 'avatars');
    this.projectsFile = path.join(this.staticDir, 'projects.yml');
    this.laddersFile = options.laddersFile ??
      (options.mockDir ? path.join(options.mockDir, 'ladders.yml') : db.LADDERS_FILE);
    this.publicDir = options.publicDir;
    this.wikiDir = options.wikiDir ??
      (options.mockDir ? path.join(options.mockDir, 'wiki') : undefined);
    this.stateFile = options.mockDir ? path.join(options.mockDir, 'state.json') : undefined;
    this.serverUrl = options.serverUrl?.replace(/\/+$/, '');
    this.arenaSecret = options.arenaSecret;
    const resolvedSecret = options.arenaSecret ?? process.env.ARENA_SECRET;
    this.arenaClient = this.serverUrl && resolvedSecret
      ? new arena.Client({serverUrl: this.serverUrl, arenaSecret: resolvedSecret})
      : undefined;
    this.sessionSecret = options.sessionSecret;
    this.log = options.log ?? (() => undefined);
    this.onTimeChange = options.onTimeChange;
    this.onCheckpoint = options.onCheckpoint;
    this.onDiscordSync = options.onDiscordSync;
    this.customSleep = options.sleep;
    this.devCookies = new Map<string, string>();
    this.poolCache = new Map();

    const initialNow = options.now ?? Math.floor(Date.now() / 1000);
    const initialSeed = options.seed ?? 20261110;
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      const loaded = JSON.parse(
        fs.readFileSync(this.stateFile, 'utf8')
      ) as Partial<State>;
      this.state = {
        ...createInitialState(initialNow, initialSeed),
        ...loaded,
        liveMatch: loaded.liveMatch ?? undefined,
        tournamentBroadcast: loaded.tournamentBroadcast ?? undefined,
      };
      if (options.now !== undefined) {
        this.state.now = options.now;
        this.state.anchorNow = options.now;
      }
      if (options.seed !== undefined) {
        this.state.rngState = options.seed >>> 0;
      }
    } else {
      this.state = createInitialState(initialNow, initialSeed);
    }
  }

  private getArenaClient(): arena.Client {
    if (this.arenaClient) return this.arenaClient;
    if (!this.serverUrl) {
      throw new Error('No serverUrl configured for Arena HTTP client');
    }
    const secret = this.arenaSecret ?? process.env.ARENA_SECRET ?? '';
    if (!secret) {
      throw new Error('Missing ARENA_SECRET for Arena HTTP client');
    }
    return new arena.Client({serverUrl: this.serverUrl, arenaSecret: secret});
  }

  saveState() {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), {recursive: true});
    fs.writeFileSync(this.stateFile, `${JSON.stringify(this.state, undefined, 2)}\n`, 'utf8');
  }

  nextFloat(): number {
    const step = stepMulberry32(this.state.rngState);
    this.state.rngState = step.nextState;
    return step.unit;
  }

  nextInt = (max: number): number => {
    if (max <= 1) return 0;
    return Math.min(max - 1, Math.floor(this.nextFloat() * max));
  };

  setNow(nowSeconds: number) {
    this.state.now = Math.floor(nowSeconds);
    this.onTimeChange?.(this.state.now);
  }

  buildLiveDocument(): arena.LiveDocument {
    const countsBySlot = this.db.getMatchCountsBySlot();
    const recentRaw = this.db.getRecentMatches(25);
    const targetPublic = this.publicDir ?? render.PUBLIC_DIR;
    return {
      updatedAt: this.state.now,
      stale: Boolean(this.state.liveStale),
      live: this.state.liveStale ? undefined : this.state.liveMatch,
      pageSize: 25,
      totalMatches: countsBySlot.all ?? recentRaw.length,
      countsBySlot,
      historyEndpoint: '/api/battles.json',
      recentMatches: arena.enrichMatchViews(targetPublic, this.db, recentRaw),
    };
  }

  async runFile(filePath: string): Promise<void> {
    const content = fs.readFileSync(filePath, 'utf8');
    await this.runScript(content);
  }

  async runScript(script: string): Promise<void> {
    const commands = parseScript(script);
    for (const cmd of commands) {
      await this.execCommand(cmd);
    }
    this.saveState();
  }

  async execLine(line: string): Promise<void> {
    const commands = parseScript(line);
    for (const cmd of commands) {
      await this.execCommand(cmd);
    }
    this.saveState();
  }

  async execTokens(tokens: string[]): Promise<void> {
    if (!tokens.length) return;
    await this.execCommand(parseCommandTokens(tokens));
    this.saveState();
  }

  async execCommand(cmd: Command): Promise<void> {
    const verb = cmd.positional[0]?.toLowerCase();
    if (!verb) return;

    switch (verb) {
      case 'reset':
        this.cmdReset(cmd);
        return;
      case 'time':
        this.cmdTime(cmd);
        return;
      case 'rng':
        this.cmdRng(cmd);
        return;
      case 'checkpoint':
        if (this.onCheckpoint) {
          const name = cmd.positional[1] ?? '';
          await this.onCheckpoint(name, this);
        }
        return;
      case 'register':
        await this.cmdRegister(cmd);
        return;
      case 'qualify':
        this.cmdSetQualification(cmd, 'qualified');
        return;
      case 'disable':
        this.cmdSetQualification(cmd, 'disabled');
        return;
      case 'reassign':
        this.cmdReassign(cmd);
        return;
      case 'refund-cooldown':
        this.cmdRefundCooldown(cmd);
        return;
      case 'discord':
        await this.cmdDiscord(cmd);
        return;
      case 'ladder':
        await this.cmdLadder(cmd);
        return;
      case 'submit':
        await this.cmdSubmit(cmd);
        return;
      case 'smoke':
        await this.cmdSmoke(cmd);
        return;
      case 'quarantine':
        await this.cmdQuarantine(cmd);
        return;
      case 'unquarantine':
        this.cmdUnquarantine(cmd);
        return;
      case 'play':
        await this.cmdPlay(cmd);
        return;
      case 'settle':
        await this.cmdSettle(cmd);
        return;
      case 'match':
        await this.cmdMatch(cmd);
        return;
      case 'live':
        await this.cmdLive(cmd);
        return;
      case 'tournament':
        await this.cmdTournament(cmd);
        return;
      case 'wiki':
        await this.cmdWiki(cmd);
        return;
      case 'render':
        this.cmdRender();
        return;
      case 'simulate':
        await this.cmdSimulate(cmd);
        return;
      default:
        throw new Error(`Unknown mock command "${verb}" at line ${cmd.lineNumber}: ${cmd.raw}`);
    }
  }

  private touchAtNow(filePath: string) {
    fs.utimesSync(filePath, this.state.now, this.state.now);
  }

  private ensureStaticInitialized() {
    fs.mkdirSync(this.staticDir, {recursive: true});
    fs.mkdirSync(this.avatarsDir, {recursive: true});
    for (const name of STATIC_FILES) {
      const src = path.join(this.baseStaticDir, name);
      const dst = path.join(this.staticDir, name);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(src, dst);
        this.touchAtNow(dst);
      }
    }
    copyStaticTours(this.staticDir, false);
    if (!fs.existsSync(this.projectsFile)) {
      const baseProjects = path.join(this.baseStaticDir, 'projects.yml');
      fs.copyFileSync(baseProjects, this.projectsFile);
      this.touchAtNow(this.projectsFile);
    }
    const zeroPngPath = path.join(this.avatarsDir, '0-error.png');
    if (!fs.existsSync(zeroPngPath)) {
      fs.writeFileSync(zeroPngPath, Buffer.from(ZERO_ERROR_PNG_BASE64, 'base64'));
    }
    if (!fs.existsSync(this.laddersFile) && fs.existsSync(this.baseLaddersFile)) {
      fs.mkdirSync(path.dirname(this.laddersFile), {recursive: true});
      fs.copyFileSync(this.baseLaddersFile, this.laddersFile);
    }
  }

  private clearDatabaseTables() {
    this.db.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      const tables = this.db.db.prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND (
             name = 'sqlite_sequence' OR
             (name NOT LIKE 'sqlite_%' AND name != 'schema_migrations')
           )`
      ).all() as Array<{name: string}>;
      this.db.inTransaction(() => {
        for (const {name} of tables) {
          this.db.db.exec(`DELETE FROM "${name.replace(/"/g, '""')}";`);
        }
      });
    } finally {
      this.db.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  private cmdReset(cmd: Command) {
    const seedFlag = getFlag(cmd, 'seed');
    const nowFlag = getFlag(cmd, 'now');
    const openLadders = hasFlag(cmd, 'open-ladders');

    const nextSeed = seedFlag !== undefined ? Number(seedFlag) : 20261110;
    const nextAnchorNow = nowFlag !== undefined
      ? parseTimestampSpec(nowFlag, this.state.now, this.state.anchorNow)
      : this.state.anchorNow;

    this.state = createInitialState(nextAnchorNow, nextSeed);
    this.onTimeChange?.(this.state.now);
    this.devCookies.clear();
    this.poolCache.clear();
    this.clearDatabaseTables();

    fs.mkdirSync(this.staticDir, {recursive: true});
    fs.mkdirSync(this.avatarsDir, {recursive: true});
    for (const name of STATIC_FILES) {
      const src = path.join(this.baseStaticDir, name);
      const dst = path.join(this.staticDir, name);
      if (fs.existsSync(src) && src !== dst) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(src, dst);
        this.touchAtNow(dst);
      }
    }
    copyStaticTours(this.staticDir, true);

    const baseProjects = path.join(this.baseStaticDir, 'projects.yml');
    if (path.resolve(baseProjects) !== path.resolve(this.projectsFile)) {
      const parsed = (yaml.parse(fs.readFileSync(baseProjects, 'utf8')) ?? []) as Project[];
      for (const proj of parsed) {
        delete proj.arena;
      }
      fs.writeFileSync(this.projectsFile, yaml.stringify(parsed), 'utf8');
      this.touchAtNow(this.projectsFile);
    }
    fs.writeFileSync(
      path.join(this.avatarsDir, '0-error.png'),
      Buffer.from(ZERO_ERROR_PNG_BASE64, 'base64')
    );

    if (fs.existsSync(this.baseLaddersFile)) {
      const parsed = db.parseLaddersYaml(fs.readFileSync(this.baseLaddersFile, 'utf8'));
      const bySlot = new Map<db.LadderSlot, db.LadderConfig>();
      const isLiveStatus = (s?: db.LadderStatus) => s === 'active' || s === 'settling';
      for (const entry of parsed) {
        const slot = entry.slot ?? db.inferLadderSlot(entry.name, entry.format);
        const existing = bySlot.get(slot);
        if (!existing || (!isLiveStatus(existing.status) && isLiveStatus(entry.status))) {
          bySlot.set(slot, entry);
        }
      }
      const normalized = [...bySlot.entries()].map(([slot, entry]) => ({
        ...entry,
        name: slot.toUpperCase(),
        status: openLadders ? 'active' : 'upcoming',
      }));
      const rawLadders = yaml.stringify(normalized);
      if (path.resolve(this.baseLaddersFile) !== path.resolve(this.laddersFile)) {
        fs.mkdirSync(path.dirname(this.laddersFile), {recursive: true});
        fs.writeFileSync(this.laddersFile, rawLadders, 'utf8');
        this.db.syncLadders(this.laddersFile, this.state.now);
      } else {
        this.db.syncLaddersFromYaml(rawLadders, this.state.now);
      }
      this.seedMockPsLadders();
    }

    if (this.mockDir) {
      fs.mkdirSync(this.mockDir, {recursive: true});
      fs.writeFileSync(
        path.join(this.mockDir, 'vgc-teams.txt'),
        `${generateValidVgcTeams(20, 42).join('\n\n')}\n`,
        'utf8'
      );
    }

    if (this.wikiDir) {
      fs.rmSync(this.wikiDir, {recursive: true, force: true});
      this.ensureWikiRepo();
    }

    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private seedMockPsLadders() {
    const refs: Record<
      string,
      Array<{
        rank: number;
        elo: number;
        rpr: number;
        rprd: number;
        gxe: number;
        username: string;
      }>
    > = {
      gen1ou: [
        {rank: 1, elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9, username: 'SpaceHunterX'},
        {rank: 10, elo: 1534, rpr: 1758, rprd: 34, gxe: 79.7, username: 'RBYVet'},
        {rank: 100, elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5, username: 'TaurosLead'},
      ],
      gen3ou: [
        {rank: 1, elo: 1855, rpr: 1785, rprd: 26, gxe: 82.0, username: 'fullsendcrashout'},
        {rank: 10, elo: 1768, rpr: 1759, rprd: 33, gxe: 79.8, username: 'ADVRoxas'},
        {rank: 100, elo: 1637, rpr: 1657, rprd: 35, gxe: 69.6, username: 'Sandstream'},
      ],
      gen9ou: [
        {rank: 1, elo: 1941, rpr: 1875, rprd: 42, gxe: 87.9, username: 'gflowers'},
        {rank: 10, elo: 1792, rpr: 1748, rprd: 32, gxe: 78.8, username: 'chillyraptor'},
        {rank: 100, elo: 1700, rpr: 1715, rprd: 36, gxe: 75.8, username: 'KingambitMain'},
      ],
      gen9randombattle: [
        {rank: 1, elo: 2427, rpr: 1964, rprd: 29, gxe: 92.1, username: 'CinccinoNew'},
        {rank: 10, elo: 2373, rpr: 1926, rprd: 26, gxe: 90.6, username: 'RandbatsAce'},
        {rank: 100, elo: 2216, rpr: 1850, rprd: 25, gxe: 86.5, username: 'ChoiceScarf'},
      ],
      gen9championsvgc2026regmc: [
        {rank: 1, elo: 1859, rpr: 1772, rprd: 39, gxe: 80.8, username: 'v stepped into'},
        {rank: 10, elo: 1749, rpr: 1729, rprd: 38, gxe: 77.1, username: 'FitzChivalry115'},
        {rank: 100, elo: 1676, rpr: 1667, rprd: 43, gxe: 70.7, username: 'TrickRoomVGC'},
      ],
      gen9championsvgc2026regmd: [
        {rank: 1, elo: 1754, rpr: 1719, rprd: 27, gxe: 76.2, username: 'spottedwoot'},
        {rank: 10, elo: 1712, rpr: 1685, rprd: 29, gxe: 72.8, username: 'scribblescribble'},
        {rank: 100, elo: 1615, rpr: 1650, rprd: 31, gxe: 69.0, username: 'FakeOutLead'},
      ],
    };
    for (const l of this.db.getLadders()) {
      const list = refs[l.format];
      if (!list || this.db.getPsLadders(l.id).length > 0) continue;
      this.db.replacePsLadders(
        l.id,
        list.map(ref => ({...ref, format: l.format, fetchedAt: this.state.now}))
      );
    }
  }

  private cmdTime(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: time <+dur|-dur|now|now-dur|iso|unix>');
    this.setNow(parseTimestampSpec(spec, this.state.now, this.state.anchorNow));
  }

  private cmdRng(cmd: Command) {
    const rngSeed = Number(cmd.positional[1]);
    if (!Number.isFinite(rngSeed)) throw new Error('Usage: rng <seed>');
    this.state.rngState = rngSeed >>> 0;
  }

  private loadProjectsArray(): Project[] {
    this.ensureStaticInitialized();
    return (yaml.parse(fs.readFileSync(this.projectsFile, 'utf8')) ?? []) as Project[];
  }

  private saveProjectsArray(projects: Project[]) {
    fs.writeFileSync(this.projectsFile, yaml.stringify(projects), 'utf8');
    this.touchAtNow(this.projectsFile);
  }

  private nextSmogonSpec(github: string, rawSmogon?: string): string {
    if (rawSmogon) {
      if (/\.\d+$/.test(rawSmogon) || /^\d+$/.test(rawSmogon)) return rawSmogon;
      this.state.smogonSeq++;
      return `${rawSmogon}.${this.state.smogonSeq}`;
    }
    const existing = this.db.getDeveloperByGitHub(github);
    if (existing) return `${existing.smogonUsername}.${existing.smogonId}`;
    this.state.smogonSeq++;
    return `${github}.${this.state.smogonSeq}`;
  }

  private nextDiscordIdentity(github: string, spec?: string): {id: string; username: string} {
    if (spec && spec !== 'auto') {
      const colon = spec.indexOf(':');
      if (colon > 0) {
        return {id: spec.slice(0, colon), username: spec.slice(colon + 1)};
      }
      if (/^\d+$/.test(spec)) {
        return {id: spec, username: github};
      }
    }
    this.state.discordSeq++;
    const id = `400000000000${String(this.state.discordSeq).padStart(6, '0')}`;
    return {id, username: spec && spec !== 'auto' ? spec : github};
  }

  private syncGuildMember(id: string, username: string) {
    this.db.db.prepare(
      'INSERT OR REPLACE INTO discord_members (id, username, updated_at) VALUES (?, ?, ?)'
    ).run(id, username, this.state.now);
  }

  private async cmdRegister(cmd: Command) {
    const name = cmd.positional[1];
    if (!name) throw new Error('Usage: register <name> [--owner <gh[:smogon]>...]');
    const slug = slugify(name).toLowerCase();
    const isPending = hasFlag(cmd, 'pending');
    const isDisabled = hasFlag(cmd, 'disabled');
    const isBanned = hasFlag(cmd, 'banned');
    const noGuild = hasFlag(cmd, 'no-guild');
    const logoFlag = getFlag(cmd, 'logo');
    const companyName = getFlag(cmd, 'company');
    const companyUrl = getFlag(cmd, 'company-url');
    const company: Project['company'] = companyName
      ? (companyUrl ? {name: companyName, url: companyUrl} : companyName)
      : undefined;
    const discordSpecs = cmd.flags.get('discord') ?? [];

    const rawOwners = cmd.flags.get('owner') ?? [];
    const ownerEntries: Array<{github: string; smogon: string}> = [];
    if (rawOwners.length === 0) {
      const defaultGh = `${slug.replace(/[^a-z0-9]/g, '')}dev`;
      ownerEntries.push({github: defaultGh, smogon: this.nextSmogonSpec(defaultGh)});
    } else {
      for (const raw of rawOwners) {
        const colon = raw.indexOf(':');
        const gh = (colon > 0 ? raw.slice(0, colon) : raw).trim().toLowerCase();
        const sm = colon > 0 ? raw.slice(colon + 1).trim() : undefined;
        ownerEntries.push({github: gh, smogon: this.nextSmogonSpec(gh, sm)});
      }
    }

    let logo: string | undefined;
    if (logoFlag === 'auto') {
      logo = `${slug}.png`;
      fs.mkdirSync(this.avatarsDir, {recursive: true});
      fs.writeFileSync(path.join(this.avatarsDir, logo), await generateAvatarPng(slug));
    } else if (logoFlag) {
      logo = logoFlag;
      const logoPath = path.join(this.avatarsDir, logo);
      if (!fs.existsSync(logoPath)) {
        fs.mkdirSync(this.avatarsDir, {recursive: true});
        fs.writeFileSync(logoPath, await generateAvatarPng(slug));
      }
    }

    const ownersMap: Record<string, string> = {};
    for (const o of ownerEntries) {
      ownersMap[o.github] = o.smogon;
    }

    const projects = this.loadProjectsArray();
    let entry = projects.find(
      p => p.name === name || (p.name && slugify(p.name).toLowerCase() === slug)
    );
    const arenaBlock: NonNullable<Project['arena']> = {
      ...(logo ? {logo} : {}),
      owners: ownersMap,
    };

    if (entry) {
      entry.arena = arenaBlock;
      if (company) entry.company = company;
    } else {
      entry = {
        name,
        site: 'https://pkmn.cc',
        ...(company ? {company} : {}),
        active: new Date(this.state.now * 1000).getUTCFullYear(),
        license: 'MIT',
        source: name === '0 ERROR'
          ? 'https://github.com/pkmn/engine'
          : `https://github.com/${ownerEntries[0].github}/${slug}`,
        ...(name === '0 ERROR'
          ? {engine: {name: 'pkmn', url: 'https://github.com/pkmn/engine'}}
          : {}),
        language: name === '0 ERROR' ? ['Zig', 'TypeScript'] : ['Python', 'Rust'],
        platform: [
          {name: 'Pokémon Showdown!', url: 'https://github.com/smogon/pokemon-showdown'},
        ],
        arena: arenaBlock,
      };
      projects.unshift(entry);
    }
    this.saveProjectsArray(projects);

    if (isBanned) {
      await this.db.syncProjectsWithSmogon(this.projectsFile, {
        avatarsDir: this.avatarsDir,
        now: this.state.now,
        refreshSmogonNames: true,
        lookupSmogon: raw => {
          const s = String(raw);
          const dot = s.lastIndexOf('.');
          const id = dot > 0 ? Number(s.slice(dot + 1)) : 999999;
          const username = dot > 0 ? s.slice(0, dot) : s;
          return Promise.resolve({
            id,
            username,
            slug: username.toLowerCase(),
            url: `https://www.smogon.com/forums/members/${username.toLowerCase()}.${id}/`,
            banned: true,
          });
        },
      });
      return;
    }

    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);

    if (isDisabled) {
      delete entry.arena;
      this.saveProjectsArray(projects);
      this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
      return;
    }

    if (!isPending) {
      const laddersFlag = getFlag(cmd, 'ladders');
      const slots = laddersFlag
        ? db.parseLadderSlotTokens([laddersFlag])
        : [...db.ALL_SLOTS];
      this.db.setAgentLadders(slug, slots, this.state.now);
    }

    if (discordSpecs[0] === 'none') return;
    // Pending projects leave Discord unlinked unless `--discord` is explicitly provided.
    if (isPending && discordSpecs.length === 0) return;

    for (let idx = 0; idx < ownerEntries.length; idx++) {
      const gh = ownerEntries[idx].github;
      const spec = discordSpecs[idx] ?? (idx === 0 ? discordSpecs[0] : undefined);
      if (spec === 'none') continue;
      if (discordSpecs.length > 0 && idx > 0 && discordSpecs[idx] === undefined) continue;
      const identity = this.nextDiscordIdentity(gh, spec);
      this.db.linkDeveloperDiscord(gh, identity.id, identity.username);
      if (!noGuild) {
        this.syncGuildMember(identity.id, identity.username);
      }
    }
  }

  private resolveAgent(spec: string) {
    const bySlug = this.db.getAgentBySlug(spec.toLowerCase()) ??
      this.db.getAgentBySlug(slugify(spec).toLowerCase());
    if (bySlug) return bySlug;
    const targetId = toID(spec);
    const all = this.db.db.prepare('SELECT slug FROM agents').all() as Array<{slug: string}>;
    for (const row of all) {
      const a = this.db.getAgentBySlug(row.slug);
      if (a && (toID(a.name) === targetId || a.name.toLowerCase() === spec.toLowerCase())) {
        return a;
      }
    }
    throw new Error(`Unknown agent "${spec}"`);
  }

  private resolveAgentVersion(spec: string, ladderId?: string) {
    const atIdx = spec.lastIndexOf('@');
    if (atIdx > 0) {
      const agentPart = spec.slice(0, atIdx);
      const verPart = spec.slice(atIdx + 1);
      const agent = this.resolveAgent(agentPart);
      const ver = this.db.getVersionBySlugAndLabel(agent.slug, verPart);
      if (!ver) {
        throw new Error(`Version "${verPart}" not found for agent "${agent.slug}"`);
      }
      return ver;
    }
    const agent = this.resolveAgent(spec);
    if (ladderId) {
      const entries = this.db.getLeaderboardEntries(ladderId)
        .filter(e => e.agentId === agent.id && e.role !== 'retired');
      if (entries.length > 0) {
        const chosen = entries[0];
        const ver = this.db.getVersionById(chosen.versionId)!;
        return {...ver, agentSlug: agent.slug, agentName: agent.name};
      }
    }
    const history = this.db.getVersionsForAgent(agent.id);
    const passed = history.find(v => v.smokeStatus === 'passed') ?? history[0];
    if (!passed) {
      throw new Error(`Agent "${agent.slug}" has no submitted versions`);
    }
    const ver = this.db.getVersionById(passed.id)!;
    return {...ver, agentSlug: agent.slug, agentName: agent.name};
  }

  private cmdSetQualification(cmd: Command, target: 'qualified' | 'disabled') {
    const spec = cmd.positional[1];
    if (!spec) throw new Error(`Usage: ${cmd.positional[0]} <agent>`);
    const agent = this.resolveAgent(spec);
    if (target === 'qualified') {
      const rawSlots = cmd.positional
        .slice(2)
        .flatMap(t => t.split(','))
        .map(t => t.trim().toLowerCase())
        .filter(Boolean);
      const slots = rawSlots.length === 0
        ? [...db.ALL_SLOTS]
        : db.parseLadderSlotTokens(rawSlots);
      this.db.setAgentLadders(agent.slug, slots, this.state.now);
      return;
    }
    const projects = this.loadProjectsArray();
    const proj = projects.find(
      p => p.name && slugify(p.name).toLowerCase() === agent.slug
    );
    if (!proj) throw new Error(`Project "${agent.name}" not found in ${this.projectsFile}`);
    delete proj.arena;
    this.saveProjectsArray(projects);
    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private cmdReassign(cmd: Command) {
    const github = cmd.positional[1];
    const targetRaw = cmd.positional[2] ?? (hasFlag(cmd, 'none') ? '--none' : undefined);
    if (!github || !targetRaw) {
      throw new Error('Usage: reassign <github> <target-agent|--none> [--smogon <spec>]');
    }
    const targetSlug = targetRaw === '--none' || targetRaw === 'none'
      ? undefined
      : this.resolveAgent(targetRaw).slug;
    const smogonFlag = getFlag(cmd, 'smogon');
    const existingDev = this.db.getDeveloperByGitHub(github);
    const smogonValue = smogonFlag
      ? this.nextSmogonSpec(github, smogonFlag)
      : existingDev
        ? `${existingDev.smogonUsername}.${existingDev.smogonId}`
        : this.nextSmogonSpec(github);

    this.ensureStaticInitialized();
    const updated = reassignDeveloperInProjectsYaml(
      fs.readFileSync(this.projectsFile, 'utf8'),
      github,
      targetSlug,
      smogonValue
    );
    fs.writeFileSync(this.projectsFile, updated.yaml, 'utf8');
    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private cmdRefundCooldown(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: refund-cooldown <agent> [rby|adv|sv|rand|vgc|smoke]');
    const agent = this.resolveAgent(spec);
    const rawTarget = cmd.positional[2];
    const target = rawTarget ? db.parseCooldownRefundTarget(rawTarget) : undefined;
    this.db.refundCooldown(agent.slug, this.state.now, target);
  }

  private async cmdDiscord(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'link') {
      const gh = cmd.positional[2]?.toLowerCase();
      if (!gh) throw new Error('Usage: discord link <github> [<id>:<username>] [--no-guild]');
      const identity = this.nextDiscordIdentity(gh, cmd.positional[3]);
      this.db.linkDeveloperDiscord(gh, identity.id, identity.username);
      if (!hasFlag(cmd, 'no-guild')) {
        this.syncGuildMember(identity.id, identity.username);
      }
      return;
    }
    if (sub === 'unlink') {
      const gh = cmd.positional[2]?.toLowerCase();
      if (!gh) throw new Error('Usage: discord unlink <github>');
      this.db.unlinkDeveloperDiscord(gh);
      return;
    }
    if (sub === 'sync') {
      if (this.onDiscordSync) {
        await this.onDiscordSync(this);
      }
      return;
    }
    throw new Error(`Unknown discord subcommand "${String(sub)}"`);
  }

  resolveLadders(spec: string): db.LadderRow[] {
    const all = this.db.getLadders();
    const trimmed = spec.trim();
    if (trimmed.toLowerCase() === 'all') {
      return all.filter(l => l.status !== 'archived');
    }
    const parts = trimmed.split(',').map(s => s.trim()).filter(Boolean);
    const out: db.LadderRow[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const lower = part.toLowerCase();
      const exact = all.find(l => l.id.toLowerCase() === lower);
      if (exact) {
        if (!seen.has(exact.id)) {
          seen.add(exact.id);
          out.push(exact);
        }
        continue;
      }
      const bySlot =
        all.find(l => l.slot === lower && (l.status === 'active' || l.status === 'upcoming')) ??
        all.find(l => l.slot === lower && l.status === 'settling') ??
        all.find(l => l.slot === lower);
      if (!bySlot) {
        throw new Error(`Unknown ladder "${part}"`);
      }
      if (!seen.has(bySlot.id)) {
        seen.add(bySlot.id);
        out.push(bySlot);
      }
    }
    return out;
  }

  private syncLadderFileStatuses() {
    if (!fs.existsSync(this.laddersFile)) return;
    if (path.resolve(this.laddersFile) === path.resolve(root('config', 'ladders.yml'))) return;
    const rows = this.db.getLadders();
    const existingCfg = (yaml.parse(fs.readFileSync(this.laddersFile, 'utf8')) ?? []) as
      db.LadderConfig[];
    const byId = new Map(existingCfg.map(c => [c.id, c]));
    const next: db.LadderConfig[] = rows.map(r => {
      const prev = byId.get(r.id);
      return {
        name: r.name,
        format: r.format,
        version: r.version,
        id: r.id,
        ...(r.discord ? {discord: r.discord} : {}),
        team: r.team,
        status: r.status,
        ...(r.teams !== undefined ? {teams: r.teams} : {}),
        ...(prev?.pools ? {pools: prev.pools} : {}),
      };
    });
    fs.writeFileSync(this.laddersFile, yaml.stringify(next), 'utf8');
  }

  private async cmdLadder(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'open') {
      const targetSpec = cmd.positional[2] ?? 'all';
      for (const ladder of this.resolveLadders(targetSpec)) {
        this.db.setLadderStatus(ladder.id, 'active', this.state.now);
      }
      this.syncLadderFileStatuses();
      return;
    }
    if (sub === 'status') {
      const targetSpec = cmd.positional[2];
      const status = cmd.positional[3] as db.LadderStatus | undefined;
      if (!targetSpec || !status) {
        throw new Error('Usage: ladder status <ladders|all> <upcoming|active|settling|archived>');
      }
      for (const ladder of this.resolveLadders(targetSpec)) {
        const updated = this.db.setLadderStatus(ladder.id, status, this.state.now);
        if (
          !this.serverUrl &&
          this.publicDir &&
          arena.isPoolsLadderPublic(updated)
        ) {
          arena.promotePoolsLogs(this.publicDir, updated.id);
        }
      }
      this.syncLadderFileStatuses();
      return;
    }
    if (sub === 'add') {
      const id = cmd.positional[2];
      const name = getFlag(cmd, 'name');
      const format = getFlag(cmd, 'format');
      if (!id || !name || !format) {
        throw new Error('Usage: ladder add <id> --name <title> --format <fmt> [--team <mode>]');
      }
      const team = (getFlag(cmd, 'team') ?? 'harvested') as db.TeamMode;
      const teamCount = team === 'pools' ? Number(getFlag(cmd, 'teams') ?? 20) : undefined;
      const status = (getFlag(cmd, 'status') ?? 'active') as db.LadderStatus;
      const discord = getFlag(cmd, 'discord');

      this.ensureStaticInitialized();
      const cfgs = fs.existsSync(this.laddersFile)
        ? ((yaml.parse(fs.readFileSync(this.laddersFile, 'utf8')) ?? []) as db.LadderConfig[])
        : [];
      const filtered = cfgs.filter(c => c.id !== id);
      const version = getFlag(cmd, 'version') ?? db.SIM_VERSION;
      filtered.push({
        name,
        format,
        version,
        id,
        ...(discord ? {discord} : {}),
        team,
        status,
        ...(teamCount !== undefined ? {teams: teamCount} : {}),
      });
      if (path.resolve(this.laddersFile) !== path.resolve(root('config', 'ladders.yml'))) {
        fs.writeFileSync(this.laddersFile, yaml.stringify(filtered), 'utf8');
      }
      this.db.syncLaddersFromYaml(yaml.stringify(filtered), this.state.now);
      this.seedMockPsLadders();
      return;
    }
    if (sub === 'rotate') {
      const oldSpec = cmd.positional[2];
      const archiveName = getFlag(cmd, 'archive-name') ?? getFlag(cmd, 'name');
      if (!oldSpec || !archiveName) {
        throw new Error(
          'Usage: ladder rotate <old> --archive-name <title> [--new <id>] ' +
          '[--new-name <title>] [--version <ver>]'
        );
      }
      const oldLadder = this.resolveLadders(oldSpec)[0];
      const newId = getFlag(cmd, 'new');
      const newTeamsFlag = getFlag(cmd, 'teams');
      const rotated = this.db.rotateLadder({
        oldLadderId: oldLadder.id,
        archivedName: archiveName,
        ...(newId
          ? {
            next: {
              id: newId,
              name: getFlag(cmd, 'new-name'),
              format: getFlag(cmd, 'format'),
              version: getFlag(cmd, 'version'),
              team: getFlag(cmd, 'team') as db.TeamMode | undefined,
              teams: newTeamsFlag !== undefined ? Number(newTeamsFlag) : undefined,
              discord: getFlag(cmd, 'discord'),
            },
          }
          : {}),
        now: this.state.now,
      });
      if (
        !this.serverUrl &&
        this.publicDir &&
        arena.isPoolsLadderPublic(rotated.oldLadder)
      ) {
        arena.promotePoolsLogs(this.publicDir, rotated.oldLadder.id);
      }
      this.syncLadderFileStatuses();
      this.seedMockPsLadders();
      return;
    }
    if (sub === 'anchor') {
      const targetSpec = cmd.positional[2];
      const verSpec = cmd.positional[3];
      if (!targetSpec || !verSpec) {
        throw new Error('Usage: ladder anchor <ladders|all> <agent>[@<ver>]');
      }
      for (const ladder of this.resolveLadders(targetSpec)) {
        const ver = this.resolveAgentVersion(verSpec, ladder.id);
        this.db.setLadderAnchor(ladder.id, ver.agentSlug, ver.version, this.state.now);
      }
      return;
    }
    if (sub === 'teams') {
      const targetSpec = cmd.positional[2] ?? 'all';
      const countFlag = getFlag(cmd, 'count');
      const count = countFlag !== undefined ? Number(countFlag) : 4;
      if (!Number.isInteger(count) || count < 2) {
        throw new Error('--count must be an integer >= 2');
      }
      const targets = this.resolveLadders(targetSpec).filter(l => l.team === 'harvested');
      if (targets.length === 0) {
        throw new Error(`No harvested ladders matched "${targetSpec}"`);
      }
      for (const ladder of targets) {
        const rawTeams = generateValidHarvestedTeams(ladder.format, count);
        const packed = teams.validateHarvestedTeams(rawTeams, ladder.format);
        this.db.replaceLadderTeams(ladder.id, packed, this.state.now);
      }
      return;
    }
    if (sub === 'archive') {
      const targetSpec = cmd.positional[2];
      if (!targetSpec) throw new Error('Usage: ladder archive <ladder> [--file <path>]');
      const ladder = this.resolveLadders(targetSpec)[0];
      const srcFile = getFlag(cmd, 'file');
      const bytes = srcFile && fs.existsSync(srcFile)
        ? fs.readFileSync(srcFile)
        : zlib.zstdCompressSync(Buffer.alloc(1024));
      if (this.serverUrl) {
        await this.getArenaClient().uploadLadderArchive(ladder.id, bytes);
      } else {
        const pubDir = this.publicDir ?? render.PUBLIC_DIR;
        const dstDir = path.join(pubDir, 'arena', 'ladders', ladder.id);
        if (ladder.team === 'pools') {
          arena.promotePoolsLogs(pubDir, ladder.id);
        }
        fs.mkdirSync(dstDir, {recursive: true});
        fs.writeFileSync(path.join(dstDir, `${ladder.id}-logs.tar.zst`), bytes);
      }
      return;
    }
    throw new Error(`Unknown ladder subcommand "${String(sub)}"`);
  }

  private async getDeveloperCookie(githubLogin: string): Promise<string> {
    const cached = this.devCookies.get(githubLogin);
    if (cached) return cached;

    if (this.sessionSecret) {
      let hash = 1000;
      for (let i = 0; i < githubLogin.length; i++) {
        hash = (hash * 31 + githubLogin.charCodeAt(i)) % 900000;
      }
      const token = auth.signToken(
        {
          github: {id: 1000 + hash, login: githubLogin},
          exp: Math.max(this.state.now, Math.floor(Date.now() / 1000)) + 86400,
        },
        this.sessionSecret
      );
      const cookie = `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
      this.devCookies.set(githubLogin, cookie);
      return cookie;
    }

    if (this.serverUrl) {
      const res = await fetch(
        `${this.serverUrl}/auth/dev?github=${encodeURIComponent(githubLogin)}`,
        {redirect: 'manual'}
      );
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const cookie = setCookie.split(';')[0];
        this.devCookies.set(githubLogin, cookie);
        return cookie;
      }
    }
    throw new Error(`Cannot mint session cookie for "${githubLogin}" (missing sessionSecret)`);
  }

  private getExpectedRating(
    versionId: number,
    agentSlug: string,
    targetKey: string
  ): number {
    return (
      this.state.expectedRatings[`v:${versionId}:${targetKey}`] ??
      this.state.expectedRatings[`v:${versionId}:*`] ??
      this.state.expectedRatings[`a:${agentSlug}:${targetKey}`] ??
      this.state.expectedRatings[`a:${agentSlug}:*`] ??
      1500
    );
  }

  private setExpectedRating(
    versionId: number,
    agentSlug: string,
    targetKey: string,
    elo: number
  ) {
    this.state.expectedRatings[`v:${versionId}:${targetKey}`] = elo;
    this.state.expectedRatings[`a:${agentSlug}:${targetKey}`] = elo;
  }

  private getMatchupBiasElo(
    p1: {versionId: number; slug: string},
    p2: {versionId: number; slug: string; version: string}
  ): number {
    const forward =
      this.state.matchupBiases[`${p1.versionId}:${p2.slug}@${p2.version}`] ??
      this.state.matchupBiases[`${p1.versionId}:${p2.slug}`] ??
      0;
    const backward =
      this.state.matchupBiases[`${p2.versionId}:${p1.slug}`] ??
      0;
    return forward - backward;
  }

  private nextAutoVersion(agentId: number): string {
    const history = this.db.getVersionsForAgent(agentId);
    if (history.length === 0) return '1.0.0';
    const latest = history[0].version;
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(latest);
    if (m) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
    return `1.0.${history.length}`;
  }

  private getVgcOffsetForSlug(slug: string): number {
    const existing = this.state.vgcOffsetBySlug[slug];
    if (existing !== undefined) return existing;
    const assigned = this.state.vgcOffsetSeq++;
    this.state.vgcOffsetBySlug[slug] = assigned;
    return assigned;
  }

  private looksLikeVersionToken(token: string | undefined): boolean {
    if (!token || token.includes('=')) return false;
    return /^v?\d+\.\d+/.test(token) || /^v\d+$/.test(token);
  }

  private async cmdSubmit(cmd: Command) {
    const agentSpec = cmd.positional[1];
    if (!agentSpec) {
      throw new Error('Usage: submit <agent> [<ver>] [<target>[=<rating>] ...] [options]');
    }
    const agent = this.resolveAgent(agentSpec);
    let posIdx = 2;
    let version: string;
    if (this.looksLikeVersionToken(cmd.positional[posIdx])) {
      version = cmd.positional[posIdx];
      posIdx++;
    } else {
      version = this.nextAutoVersion(agent.id);
    }

    const ratingFlag = getFlag(cmd, 'rating');
    const fallbackRating = ratingFlag !== undefined ? Number(ratingFlag) : undefined;
    const ladderIds: string[] = [];
    const tournamentIds: string[] = [];
    const targetRatings = new Map<string, number>();

    const tourFlag = getFlag(cmd, 'tournament');
    if (tourFlag) {
      for (const tid of tourFlag.split(',').map(s => s.trim()).filter(Boolean)) {
        if (!tournamentIds.includes(tid)) tournamentIds.push(tid);
      }
    }

    for (let i = posIdx; i < cmd.positional.length; i++) {
      const raw = cmd.positional[i];
      const eq = raw.indexOf('=');
      const lhs = eq > 0 ? raw.slice(0, eq) : raw;
      const rhs = eq > 0 ? Number(raw.slice(eq + 1)) : fallbackRating;

      if (lhs.startsWith('tournament:')) {
        const tid = lhs.slice('tournament:'.length);
        if (!tournamentIds.includes(tid)) tournamentIds.push(tid);
        if (rhs !== undefined && Number.isFinite(rhs)) targetRatings.set(`tournament:${tid}`, rhs);
        continue;
      }

      for (const ladder of this.resolveLadders(lhs)) {
        if (!ladderIds.includes(ladder.id)) ladderIds.push(ladder.id);
        if (rhs !== undefined && Number.isFinite(rhs)) targetRatings.set(ladder.id, rhs);
      }
    }

    if (ladderIds.length === 0 && tournamentIds.length === 0) {
      for (const ladder of this.db.getActiveLadders()) {
        ladderIds.push(ladder.id);
        if (fallbackRating !== undefined) targetRatings.set(ladder.id, fallbackRating);
      }
    }

    const pkgFlag = getFlag(cmd, 'pkg') as 'bundle' | 'oci' | undefined;
    const pkg: 'bundle' | 'oci' = pkgFlag ??
      (tournamentIds.length > 0 && ladderIds.length === 0 ? 'oci' : 'bundle');
    const url = getFlag(cmd, 'url') ?? (
      pkg === 'oci'
        ? `ghcr.io/pkmn-mock/${agent.slug}:${version}`
        : `https://github.com/pkmn/${agent.slug}/releases/download/${version}/${agent.slug}.tar.zst`
    );
    const sha256 = getFlag(cmd, 'sha256') ?? sha256OfTag(`${agent.slug}-${version}`);
    const authToken = getFlag(cmd, 'auth-token');
    const byFlag = getFlag(cmd, 'by');
    const devs = this.db.getDevelopersForAgent(agent.id);
    const dev = byFlag
      ? this.db.getDeveloperByGitHub(byFlag)
      : devs[0];

    const teamsFlag = getFlag(cmd, 'teams') ?? 'auto';
    let rawVgcTeams: string[] | undefined;
    const poolsLadders = ladderIds
      .map(id => this.db.getLadder(id)!)
      .filter(l => l?.team === 'pools');

    if (poolsLadders.length > 0 && teamsFlag !== 'none') {
      const needsTeams = teamsFlag !== 'auto' ||
        poolsLadders.some(l => !this.db.hasActiveLadderTeams(l.id, agent.id));
      if (needsTeams) {
        if (teamsFlag === 'auto' || teamsFlag === 'new') {
          const offset = teamsFlag === 'new'
            ? (this.state.vgcOffsetSeq++)
            : this.getVgcOffsetForSlug(agent.slug);
          rawVgcTeams = generateValidVgcTeams(20, offset);
        } else {
          rawVgcTeams = teams.splitSubmittedTeams(fs.readFileSync(teamsFlag, 'utf8'));
        }
      }
    }

    const smokeMode = (getFlag(cmd, 'smoke') ?? 'pass').toLowerCase() as
      'pass' | 'staged' | 'pending' | 'fail';
    const smokeError = getFlag(cmd, 'error');
    const bytesFlag = getFlag(cmd, 'bytes');
    const durFlag = getFlag(cmd, 'duration-millis');
    const initFlag = getFlag(cmd, 'init-millis');
    const previewFlag = getFlag(cmd, 'team-preview-millis');
    const turnFlag = getFlag(cmd, 'turn-millis');
    const ramFlag = getFlag(cmd, 'ram');
    const pendingMeta: PendingSmokeConfig = {
      status: smokeMode === 'fail' ? 'fail' : smokeMode === 'staged' ? 'staged' : 'pass',
      ...(smokeError !== undefined ? {error: smokeError} : {}),
      ...(bytesFlag !== undefined ? {bytes: parseBytesSpec(bytesFlag)} : {}),
      ...(durFlag !== undefined ? {durationMillis: Number(durFlag)} : {}),
      ...(initFlag !== undefined ? {initMillis: Number(initFlag)} : {}),
      ...(previewFlag !== undefined ? {teamPreviewMillis: Number(previewFlag)} : {}),
      ...(turnFlag !== undefined ? {turnMillis: Number(turnFlag)} : {}),
      ...(ramFlag !== undefined ? {ram: Number(ramFlag)} : {}),
    };

    let versionId: number;
    if (this.serverUrl) {
      if (!dev) {
        throw new Error(`No developer registered for agent "${agent.slug}" to submit via HTTP`);
      }
      const cookie = await this.getDeveloperCookie(dev.githubLogin);
      const res = await fetch(`${this.serverUrl}/api/submissions`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie,
        },
        body: JSON.stringify({
          version,
          package: pkg,
          url,
          sha256,
          ...(authToken ? {authToken} : {}),
          ladders: ladderIds,
          ...(tournamentIds.length > 0 ? {tournaments: tournamentIds} : {}),
          ...(rawVgcTeams ? {teams: rawVgcTeams} : {}),
        }),
      });
      if (res.status !== 201) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `POST /api/submissions for ${agent.slug}@${version} failed (${res.status}): ${errBody}`
        );
      }
      const created = this.db.getVersionBySlugAndLabel(agent.slug, version);
      if (!created) {
        throw new Error(`Submitted ${agent.slug}@${version} not found in SQLite`);
      }
      versionId = created.id;
    } else {
      const teamsByLadder: Record<string, string[]> = {};
      if (rawVgcTeams) {
        const canonical = teams.splitSubmittedTeams(rawVgcTeams);
        for (const pl of poolsLadders) {
          teamsByLadder[pl.id] = canonical;
        }
      }
      const created = this.db.createSubmission({
        agentId: agent.id,
        developerId: dev?.id,
        version,
        package: pkg,
        url,
        sha256,
        ladderIds,
        tournamentIds: tournamentIds.length > 0 ? tournamentIds : undefined,
        teamsByLadder: Object.keys(teamsByLadder).length > 0 ? teamsByLadder : undefined,
        now: this.state.now,
      });
      versionId = created.id;
    }

    if (fallbackRating !== undefined) {
      this.setExpectedRating(versionId, agent.slug, '*', fallbackRating);
    }
    for (const [key, elo] of targetRatings) {
      this.setExpectedRating(versionId, agent.slug, key, elo);
    }
    for (const tid of tournamentIds) {
      if (!targetRatings.has(`tournament:${tid}`) && fallbackRating !== undefined) {
        this.setExpectedRating(versionId, agent.slug, `tournament:${tid}`, fallbackRating);
      }
    }

    const vsList = cmd.flags.get('vs') ?? [];
    for (const vsItem of vsList) {
      for (const pair of vsItem.split(',').map(s => s.trim()).filter(Boolean)) {
        const colon = pair.lastIndexOf(':');
        if (colon <= 0) continue;
        const oppSpec = pair.slice(0, colon).trim();
        const deltaElo = Number(pair.slice(colon + 1));
        if (!Number.isFinite(deltaElo)) continue;
        if (oppSpec.includes('@')) {
          const oppVer = this.resolveAgentVersion(oppSpec);
          this.state.matchupBiases[`${versionId}:${oppVer.agentSlug}@${oppVer.version}`] = deltaElo;
        } else {
          const oppAgent = this.resolveAgent(oppSpec);
          this.state.matchupBiases[`${versionId}:${oppAgent.slug}`] = deltaElo;
        }
      }
    }

    this.state.pendingSmoke[String(versionId)] = pendingMeta;
    if (smokeMode !== 'pending') {
      await this.smokeSpecificVersion(versionId, pendingMeta, hasFlag(cmd, 'notified'));
    }
  }

  private computeTelemetryForVersion(
    versionId: number,
    agentId: number,
    hasTeamPreview = false
  ) {
    return {
      bytes: (120 + ((agentId * 37 + versionId * 19) % 280)) * 1024 * 1024,
      durationMillis: 1600 + ((agentId * 173 + versionId * 89) % 2400),
      initMillis: 380 + ((agentId * 67 + versionId * 43) % 420),
      teamPreviewMillis: hasTeamPreview
        ? 180 + ((agentId * 29 + versionId * 17) % 240)
        : undefined,
      turnMillis: 210 + ((agentId * 41 + versionId * 23) % 240),
      ram: 540 + ((agentId * 131 + versionId * 67) % 1400),
    };
  }

  private hasTeamPreviewForTargets(ladderIds: readonly string[], tourIds: readonly string[]) {
    for (const lid of ladderIds) {
      const l = this.db.getLadder(lid);
      if (l && (l.slot === 'sv' || l.slot === 'vgc')) return true;
    }
    for (const tid of tourIds) {
      const t = this.db.getTournament(tid);
      if (
        t &&
        (t.format.includes('vgc') || (!t.format.includes('random') && /^gen[5-9]/.test(t.format)))
      ) {
        return true;
      }
    }
    return false;
  }

  private buildMockDiagnostics(
    ver: db.AgentVersionRow,
    smokeStatus: 'passed' | 'staged' | 'failed',
    meta: PendingSmokeConfig,
    telemetry: {durationMillis: number; ram: number}
  ): db.SmokeDiagnosticInput[] {
    const agent = this.db.getAgentById(ver.agentId);
    const name = agent?.name ?? `Agent ${ver.agentId}`;
    const slug = agent?.slug ?? '';
    const infoStatus: db.InfoStatus = slug === 'pokerus' || smokeStatus === 'failed'
      ? 'none'
      : slug === '0-error' && ver.version === '1.1.0'
        ? 'partial'
        : 'full';
    const hasAiLog = infoStatus !== 'none';
    const targets: Array<{ladderId?: string; tournamentId?: string; format: string}> = [];
    const seenFormats = new Set<string>();
    for (const lid of ver.ladders) {
      const l = this.db.getLadder(lid);
      const format = l?.format ?? lid;
      if (seenFormats.has(format)) continue;
      seenFormats.add(format);
      targets.push({ladderId: lid, format});
    }
    for (const tid of ver.tournaments) {
      const t = this.db.getTournament(tid);
      const format = t?.format ?? 'gen9ou';
      if (seenFormats.has(format)) continue;
      seenFormats.add(format);
      targets.push({tournamentId: tid, format});
    }
    const genForFormat = (fmt: string) => {
      const m = /^gen(\d+)/.exec(fmt);
      return m ? m[1] : '9';
    };
    const isDoubles = (fmt: string) => fmt.includes('vgc') || fmt.includes('doubles');
    return targets.map(t => {
      const gen = genForFormat(t.format);
      const lines = [
        `|player|p1|${name} (P1)|1|`,
        `|player|p2|${name} (P2)|1|`,
        `|gametype|${isDoubles(t.format) ? 'doubles' : 'singles'}`,
        `|gen|${gen}`,
        `|tier|[Gen ${gen}] ${t.format}`,
        '|start',
        '|split|p1',
        '|switch|p1a: Tauros|Tauros|353/353',
        '|switch|p1a: Tauros|Tauros|100/100',
        '|split|p2',
        '|switch|p2a: Chansey|Chansey|703/703',
        '|switch|p2a: Chansey|Chansey|100/100',
        '|turn|1',
        ...(hasAiLog
          ? [
            '|ai|p1|{"win":0.54,"depth":10,"nodes":18400,"nps":420000}',
            '|ai|p2|{"win":0.47,"depth":9,"nodes":16100,"nps":395000}',
          ]
          : []),
        '|move|p1a: Tauros|Body Slam|p2a: Chansey',
        '|split|p2',
        '|-damage|p2a: Chansey|421/703',
        '|-damage|p2a: Chansey|60/100',
        '|move|p2a: Chansey|Thunder Wave|p1a: Tauros',
        '|-status|p1a: Tauros|par',
        '|turn|2',
        ...(hasAiLog
          ? [
            '|ai|p1|{"win":0.61,"depth":11,"nodes":24500,"nps":450000}',
            '|ai|p2|{"win":0.39,"depth":10,"nodes":21200,"nps":410000}',
          ]
          : []),
        smokeStatus === 'failed' ? `|win|${name} (P2)` : `|win|${name} (P1)`,
      ];
      const errText = smokeStatus === 'failed'
        ? (meta.error ?? `Diagnostic test failed in ${ver.version}`)
        : undefined;
      return {
        ...(t.ladderId ? {ladderId: t.ladderId} : {}),
        ...(t.tournamentId ? {tournamentId: t.tournamentId} : {}),
        format: t.format,
        turns: 2,
        endReason: smokeStatus === 'failed' ? 'crash' : 'win',
        durationMillis: meta.durationMillis ?? telemetry.durationMillis,
        battleLog: lines.join('\n'),
        infoStatus,
        p1Stderr: errText ?? `loaded weights\nready (${t.format})`,
        p2Stderr: `loaded weights\nready (${t.format})`,
        p1CpuCores: 3.4,
        p2CpuCores: 3.2,
        p1PeakRam: meta.ram ?? telemetry.ram,
        p2PeakRam: Math.max(64, (meta.ram ?? telemetry.ram) - 18),
      };
    });
  }

  private async smokeSpecificVersion(
    versionId: number,
    meta: PendingSmokeConfig,
    markNotified = false
  ) {
    const ver = this.db.getVersionById(versionId);
    if (!ver) throw new Error(`Unknown versionId ${versionId}`);
    const smokeStatus = meta.status === 'fail'
      ? 'failed'
      : meta.status === 'staged'
        ? 'staged'
        : 'passed';
    const hasTeamPreview = this.hasTeamPreviewForTargets(ver.ladders, ver.tournaments);
    const telemetry = this.computeTelemetryForVersion(versionId, ver.agentId, hasTeamPreview);
    const initMillis = meta.initMillis ?? telemetry.initMillis;
    const teamPreviewMillis = meta.teamPreviewMillis ?? telemetry.teamPreviewMillis;
    const diagnostics = this.buildMockDiagnostics(ver, smokeStatus, meta, telemetry);

    if (this.serverUrl) {
      const client = this.getArenaClient();
      await client.reportSubmissionStatus({
        versionId,
        smokeStatus,
        unpackedBytes: meta.bytes ?? telemetry.bytes,
        smokeDurationMillis: meta.durationMillis ?? telemetry.durationMillis,
        smokeInitMillis: initMillis,
        ...(teamPreviewMillis !== undefined ? {smokeTeamPreviewMillis: teamPreviewMillis} : {}),
        smokeTurnMillis: meta.turnMillis ?? telemetry.turnMillis,
        smokePeakRam: meta.ram ?? telemetry.ram,
        ...(smokeStatus === 'failed'
          ? {smokeError: meta.error ?? `Smoke test failed in ${ver.version}`}
          : {}),
        ...(diagnostics.length ? {diagnostics} : {}),
      });
    } else {
      const passedOrStaged = smokeStatus !== 'failed';
      this.db.applySubmissionStatus({
        versionId,
        smokeStatus,
        unpackedBytes: passedOrStaged ? (meta.bytes ?? telemetry.bytes) : undefined,
        smokeDurationMillis: passedOrStaged
          ? (meta.durationMillis ?? telemetry.durationMillis)
          : undefined,
        smokeInitMillis: passedOrStaged ? initMillis : undefined,
        smokeTeamPreviewMillis: passedOrStaged ? teamPreviewMillis : undefined,
        smokeTurnMillis: passedOrStaged
          ? (meta.turnMillis ?? telemetry.turnMillis)
          : undefined,
        smokePeakRam: passedOrStaged ? (meta.ram ?? telemetry.ram) : undefined,
        smokeError: smokeStatus === 'failed'
          ? (meta.error ?? `Smoke test failed in ${ver.version}`)
          : undefined,
        ...(diagnostics.length ? {diagnostics} : {}),
        now: this.state.now + 5,
      });
      if (markNotified) {
        this.db.markVersionNotified(versionId);
      }
    }
    delete this.state.pendingSmoke[String(versionId)];
  }

  private async cmdSmoke(cmd: Command) {
    const targetSpec = cmd.positional[1] ?? 'all';
    const forceFail = hasFlag(cmd, 'fail');
    const forceStaged = hasFlag(cmd, 'staged');
    const forcePass = hasFlag(cmd, 'pass');
    const errorFlag = getFlag(cmd, 'error');
    const bytesFlag = getFlag(cmd, 'bytes');
    const durFlag = getFlag(cmd, 'duration-millis');
    const initFlag = getFlag(cmd, 'init-millis');
    const previewFlag = getFlag(cmd, 'team-preview-millis');
    const turnFlag = getFlag(cmd, 'turn-millis');
    const ramFlag = getFlag(cmd, 'ram');

    let pendingList: Array<{versionId: number; agentId: number; ladders: string[]}>;
    if (this.serverUrl) {
      const payload = await this.getArenaClient().getPendingSubmissions();
      pendingList = payload.submissions;
    } else {
      pendingList = this.db.getPendingSubmissions().map(p => ({
        versionId: p.versionId,
        agentId: p.agentId,
        ladders: p.ladders,
      }));
    }

    if (targetSpec.toLowerCase() !== 'all') {
      const targetVer = this.resolveAgentVersion(targetSpec);
      pendingList = pendingList.filter(p => p.versionId === targetVer.id);
    }

    for (const sub of pendingList) {
      const stored = this.state.pendingSmoke[String(sub.versionId)] ?? {};
      const status: 'pass' | 'staged' | 'fail' = forceFail
        ? 'fail'
        : forceStaged
          ? 'staged'
          : forcePass
            ? 'pass'
            : (stored.status ?? 'pass');
      const meta: PendingSmokeConfig = {
        status,
        error: errorFlag ?? stored.error,
        bytes: bytesFlag !== undefined ? parseBytesSpec(bytesFlag) : stored.bytes,
        durationMillis: durFlag !== undefined ? Number(durFlag) : stored.durationMillis,
        initMillis: initFlag !== undefined ? Number(initFlag) : stored.initMillis,
        teamPreviewMillis: previewFlag !== undefined
          ? Number(previewFlag)
          : stored.teamPreviewMillis,
        turnMillis: turnFlag !== undefined ? Number(turnFlag) : stored.turnMillis,
        ram: ramFlag !== undefined ? Number(ramFlag) : stored.ram,
      };

      if (this.serverUrl) {
        const ver = this.db.getVersionById(sub.versionId)!;
        const hasTeamPreview = this.hasTeamPreviewForTargets(ver.ladders, ver.tournaments);
        const telemetry = this.computeTelemetryForVersion(
          sub.versionId,
          sub.agentId,
          hasTeamPreview
        );
        const initMillis = meta.initMillis ?? telemetry.initMillis;
        const teamPreviewMillis = meta.teamPreviewMillis ?? telemetry.teamPreviewMillis;
        await this.getArenaClient().reportSubmissionStatus({
          versionId: sub.versionId,
          smokeStatus: status === 'fail' ? 'failed' : 'passed',
          unpackedBytes: meta.bytes ?? telemetry.bytes,
          smokeDurationMillis: meta.durationMillis ?? telemetry.durationMillis,
          smokeInitMillis: initMillis,
          ...(teamPreviewMillis !== undefined ? {smokeTeamPreviewMillis: teamPreviewMillis} : {}),
          smokeTurnMillis: meta.turnMillis ?? telemetry.turnMillis,
          smokePeakRam: meta.ram ?? telemetry.ram,
          ...(status === 'fail'
            ? {smokeError: meta.error ?? `Boot failure in ${ver.version}`}
            : {}),
        });
        delete this.state.pendingSmoke[String(sub.versionId)];
      } else {
        await this.smokeSpecificVersion(sub.versionId, meta, hasFlag(cmd, 'notified'));
      }
    }
  }

  private async cmdQuarantine(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: quarantine <agent>[@<ver>] [--reason <msg>]');
    const ver = this.resolveAgentVersion(spec);
    const reason = getFlag(cmd, 'reason') ?? 'Quarantined due to repeated runtime crashes';
    const via = getFlag(cmd, 'via') ?? (this.serverUrl ? 'runner' : 'admin');
    if (via === 'runner' && this.serverUrl) {
      await this.getArenaClient().reportSubmissionStatus({
        versionId: ver.id,
        smokeStatus: 'quarantined',
        smokeError: reason,
      });
      return;
    }
    this.db.quarantineVersion(ver.agentSlug, ver.version, reason, this.state.now);
  }

  private cmdUnquarantine(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: unquarantine <agent>[@<ver>]');
    const ver = this.resolveAgentVersion(spec);
    this.db.unquarantineVersion(ver.agentSlug, ver.version, this.state.now);
  }

  private sampleDavidsonSingleGame(
    expectedP1: number,
    expectedP2: number,
    biasElo: number,
    tieRate: number
  ): ratings.GameOutcome {
    const delta = (expectedP1 - expectedP2 + biasElo) / ratings.ELO_SCALE;
    const clampedTie = Math.max(0, Math.min(0.8, tieRate));
    const nu = clampedTie > 0 ? (2 * clampedTie) / (1 - clampedTie) : 0;
    const w = Math.exp(0.5 * delta);
    const l = 1 / w;
    const Z = w + l + nu;
    const u = this.nextFloat();
    if (u < w / Z) return 'W';
    if (u < (w + nu) / Z) return 'T';
    return 'L';
  }

  private buildPoolForLadder(ladder: db.LadderRow): teams.CanonicalPoolEntry[] {
    const entries = this.db.getLeaderboardEntries(ladder.id);
    const activeAgentIds = new Set(
      entries.filter(e => e.role !== 'retired').map(e => e.agentId)
    );
    const activeRosters = this.db.getActiveRosterForLadder(ladder.id)
      .filter(r => activeAgentIds.has(r.agentId));
    const cacheKey = activeRosters
      .map(r => `${r.agentId}:${r.submittedAt}:${r.teams.length}:${r.teams[0]?.packed ?? ''}`)
      .join('|');
    const cached = this.poolCache.get(ladder.id);
    if (cached?.key === cacheKey) return cached.pool;

    const roster = activeRosters.map(r => ({
      agentId: r.agentId,
      agentName: r.agentName,
      teams: r.teams.map(t => t.packed),
    }));
    const pool = teams.buildCanonicalTeamPool(roster, ladder.format);
    this.poolCache.set(ladder.id, {key: cacheKey, pool});
    return pool;
  }

  private resolvePoolLabelSpec(
    ladder: db.LadderRow,
    spec: string | undefined,
    sampledDefault: string | undefined
  ): string | undefined {
    if (!spec) return sampledDefault;
    if (/^(?:P[12]:)?[0-9a-f]{12}$/.test(spec)) return spec;
    const pool = this.buildPoolForLadder(ladder);
    const colon = spec.indexOf(':');
    const prefix = colon > 0 ? spec.slice(0, colon) : 'hash';
    const agentPart = colon > 0 ? spec.slice(colon + 1) : spec;
    const targetAgent = this.resolveAgent(agentPart);
    const entry = pool.find(e => e.owners.has(targetAgent.id));
    if (!entry) {
      throw new Error(`No pool team found for agent "${targetAgent.slug}" on ${ladder.id}`);
    }
    if (prefix === 'P1' || prefix === 'P2') {
      return teams.formatPoolTeamLabel(entry.canonicalPacked, prefix);
    }
    return teams.hashTeam(entry.canonicalPacked);
  }

  private getRosterAgentIds(ladder: db.LadderRow): ReadonlySet<number> | undefined {
    if (ladder.team !== 'pools') return undefined;
    return new Set(this.db.getActiveRosterForLadder(ladder.id).map(r => r.agentId));
  }

  private getPlayableActiveEntries(ladder: db.LadderRow): db.LeaderboardEntryView[] {
    const rosterIds = this.getRosterAgentIds(ladder);
    return this.db.getLeaderboardEntries(ladder.id).filter(
      e => e.role !== 'retired' && (!rosterIds || rosterIds.has(e.agentId))
    );
  }

  private buildCandidateLadderState(ladder: db.LadderRow): {
    state: ratings.LadderMatchState;
    entries: db.LeaderboardEntryView[];
  } | undefined {
    const entries = this.db.getLeaderboardEntries(ladder.id);
    const state = arena.buildLadderMatchState({
      ladder,
      entries,
      pairs: this.db.getPairAggregatesForLadder(ladder.id),
      lastMatchNumber: this.state.lastMatchNumberByLadder[ladder.id] ?? 0,
      rosterAgentIds: this.getRosterAgentIds(ladder),
    });
    return state ? {state, entries} : undefined;
  }

  private async executeMatchPair(opts: {
    ladder: db.LadderRow;
    p1: {
      versionId: number;
      agentId: number;
      slug: string;
      name: string;
      version: string;
      teamSpec?: string;
    };
    p2: {
      versionId: number;
      agentId: number;
      slug: string;
      name: string;
      version: string;
      teamSpec?: string;
    };
    completedAt: number;
    tieRate?: number;
    faultRate?: number;
    forcedOutcome?: ratings.MatchCategory;
    g1Reason?: string;
    g2Reason?: string;
    emitHeartbeats?: boolean;
    writeLogs?: boolean;
  }): Promise<{matchId: string; archivedLadder: boolean}> {
    const {ladder, p1, p2} = opts;
    let p1TeamLabel: string | undefined;
    let p2TeamLabel: string | undefined;
    let sampledT1Packed: string | undefined;
    let sampledT2Packed: string | undefined;
    if (ladder.team === 'pools') {
      const pool = this.buildPoolForLadder(ladder);
      const sampled = teams.samplePoolsPair(
        pool,
        p1.agentId,
        p2.agentId,
        this.nextInt,
        ladder.min
      );
      sampledT1Packed = sampled.t1Packed;
      sampledT2Packed = sampled.t2Packed;
      p1TeamLabel = this.resolvePoolLabelSpec(ladder, p1.teamSpec, sampled.t1Label);
      p2TeamLabel = this.resolvePoolLabelSpec(ladder, p2.teamSpec, sampled.t2Label);
    }

    const defaultTieRate = ladder.team === 'harvested' ? 0.025 : 0;
    const tieRate = opts.tieRate ?? defaultTieRate;
    const e1 = this.getExpectedRating(p1.versionId, p1.slug, ladder.id);
    const e2 = this.getExpectedRating(p2.versionId, p2.slug, ladder.id);
    const bias = this.getMatchupBiasElo(p1, p2);

    let g1: ratings.GameOutcome;
    let g2: ratings.GameOutcome;
    if (opts.forcedOutcome) {
      g1 = opts.forcedOutcome[0] as ratings.GameOutcome;
      g2 = opts.forcedOutcome[1] as ratings.GameOutcome;
    } else {
      g1 = this.sampleDavidsonSingleGame(e1, e2, bias, tieRate);
      g2 = this.sampleDavidsonSingleGame(e1, e2, bias, tieRate);
    }
    const category = normalizeMatchCategory(g1, g2);

    const pickReason = (outcome: ratings.GameOutcome, override?: string): string => {
      if (override) return override;
      if (outcome === 'T') return 'tie-100-turns';
      if (opts.faultRate && opts.faultRate > 0 && this.nextFloat() < opts.faultRate) {
        return this.nextInt(2) === 0 ? 'timeout' : 'crash';
      }
      return 'win';
    };

    const g1Reason = pickReason(g1, opts.g1Reason);
    const g2Reason = pickReason(g2, opts.g2Reason);
    const sampleTurns = (outcome: ratings.GameOutcome) =>
      outcome === 'T' ? 100 : (ladder.slot === 'vgc' ? 7 + this.nextInt(9) : 20 + this.nextInt(28));
    const g1Turns = sampleTurns(g1);
    const g2Turns = sampleTurns(g2);

    this.state.matchSeq++;
    this.state.lastMatchNumberByLadder[ladder.id] = this.state.matchSeq;
    const prefix = ladder.slot === 'vgc' ? 'vgc' : ladder.format;
    const matchId = `${prefix}-${String(this.state.matchSeq).padStart(7, '0')}`;

    const p1Ram = 720 + ((p1.versionId * 47) % 980);
    const p2Ram = 720 + ((p2.versionId * 53) % 980);
    const p1TurnMillis = 230 + ((p1.versionId * 29) % 240);
    const p2TurnMillis = 240 + ((p2.versionId * 31) % 240);
    const p1Cpu = Math.round((1.6 + ((p1.versionId * 13) % 46) / 10) * 10) / 10;
    const p2Cpu = Math.round((1.6 + ((p2.versionId * 17) % 46) / 10) * 10) / 10;
    const gpuPercentFor = (slug: string, versionId: number): number | undefined => {
      if (slug !== '0-error' && slug !== 'metamon' && slug !== 'pokechamp' && slug !== 'magpie') {
        return undefined;
      }
      return Math.round((68 + ((versionId * 11) % 28)) * 10) / 10;
    };
    const p1Gpu = gpuPercentFor(p1.slug, p1.versionId);
    const p2Gpu = gpuPercentFor(p2.slug, p2.versionId);
    const p1ErrSeed = (this.state.matchSeq + p1.versionId * 7) % 19;
    const p2ErrSeed = (this.state.matchSeq + p2.versionId * 11) % 19;
    const p1CantMove = p1.slug !== '0-error' && p1ErrSeed === 0 ? 1 : 0;
    const p1Target = p1.slug !== '0-error' && p1ErrSeed === 3 ? 1 : 0;
    const p1Unavail = p1ErrSeed === 5 ? 1 : 0;
    const p2CantSwitch = p2.slug !== '0-error' && p2ErrSeed === 1 ? 1 : 0;
    const p2Unavail = p2ErrSeed === 7 ? 1 : 0;

    const shouldEmitLogs =
      (ladder.team === 'random' || ladder.team === 'pools') &&
      (opts.writeLogs || Boolean(this.serverUrl));
    let game1Log: string | undefined;
    let game2Log: string | undefined;
    if (shouldEmitLogs) {
      const t1Packed = sampledT1Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq);
      const t2Packed = sampledT2Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq + 1);
      const g2Seat1Outcome: 'W' | 'L' | 'T' = g2 === 'W' ? 'L' : g2 === 'L' ? 'W' : 'T';
      game1Log = buildShowdownTournamentLog({
        format: ladder.format,
        p1Name: p1.name,
        p2Name: p2.name,
        p1TeamPacked: t1Packed,
        p2TeamPacked: t2Packed,
        outcome: g1,
      });
      game2Log = buildShowdownTournamentLog({
        format: ladder.format,
        p1Name: p2.name,
        p2Name: p1.name,
        p1TeamPacked: t1Packed,
        p2TeamPacked: t2Packed,
        outcome: g2Seat1Outcome,
      });
    }

    if (opts.emitHeartbeats && this.serverUrl) {
      const client = this.getArenaClient();
      const timer = arena.timerSettingsForFormat(ladder.format);
      const inc = timer.addPerTurnSeconds;
      const g1P1Bank = Math.max(0, timer.startingSeconds - 5);
      const g1P2Bank = Math.max(0, timer.startingSeconds - 8);
      const g2P1Bank = Math.max(0, timer.startingSeconds - 12);
      const g2P2Bank = Math.max(0, timer.startingSeconds - 14);
      const emitLiveLines = arena.isLadderPublic(ladder);
      const hbT1 = sampledT1Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq);
      const hbT2 = sampledT2Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq + 1);
      const gen = parseFormatGen(ladder.format);
      const hbLimit = ladder.format.toLowerCase().includes('vgc') ? 4 : 6;
      const hbT1Mons = tournaments.parsePackedTeamSpecies(hbT1).slice(0, hbLimit);
      const hbT2Mons = tournaments.parsePackedTeamSpecies(hbT2).slice(0, hbLimit);
      const g1P1Pokemon = buildSampleSidePokemon('p1', hbT1Mons, true, gen);
      const g1P2Pokemon = buildSampleSidePokemon('p2', hbT2Mons, true, gen);
      const g2P1Pokemon = buildSampleSidePokemon('p1', hbT1Mons, true, gen);
      const g2P2Pokemon = buildSampleSidePokemon('p2', hbT2Mons, true, gen);

      this.state.heartbeatSeq++;
      await client.sendHeartbeat({
        heartbeatSeq: this.state.heartbeatSeq,
        matchId,
        ladderId: ladder.id,
        format: ladder.format,
        game: 1,
        turn: Math.min(12, g1Turns),
        activeSlot: 'p1',
        turnStartedAt: opts.completedAt,
        turnBudgetSeconds: Math.min(timer.maxPerTurnSeconds, g1P1Bank),
        incrementSeconds: inc,
        viewer: {
          ...(emitLiveLines && game1Log ? {lines: game1Log.trim().split('\n')} : {}),
          p1: {pokemon: g1P1Pokemon},
          p2: {pokemon: g1P2Pokemon},
        },
        p1: {
          slug: p1.slug,
          name: p1.name,
          version: p1.version,
          bankSeconds: g1P1Bank,
          lastTurnMillis: p1TurnMillis,
          meanTurnMillis: p1TurnMillis,
          ram: p1Ram,
          cpuCores: p1Cpu,
          ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
          ...(p1TeamLabel ? {team: p1TeamLabel} : {}),
        },
        p2: {
          slug: p2.slug,
          name: p2.name,
          version: p2.version,
          bankSeconds: g1P2Bank,
          lastTurnMillis: p2TurnMillis,
          meanTurnMillis: p2TurnMillis,
          ram: p2Ram,
          cpuCores: p2Cpu,
          ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
          ...(p2TeamLabel ? {team: p2TeamLabel} : {}),
        },
      });

      this.state.heartbeatSeq++;
      await client.sendHeartbeat({
        heartbeatSeq: this.state.heartbeatSeq,
        matchId,
        ladderId: ladder.id,
        format: ladder.format,
        game: 2,
        turn: Math.min(15, g2Turns),
        activeSlot: 'p2',
        turnStartedAt: opts.completedAt,
        turnBudgetSeconds: Math.min(timer.maxPerTurnSeconds, g2P2Bank),
        incrementSeconds: inc,
        viewer: {
          ...(emitLiveLines && game2Log ? {lines: game2Log.trim().split('\n')} : {}),
          p1: {pokemon: g2P1Pokemon},
          p2: {pokemon: g2P2Pokemon},
        },
        game1Summary: {
          ...(g1 === 'W'
            ? {winnerSlot: 'p1' as const}
            : g1 === 'L'
              ? {winnerSlot: 'p2' as const}
              : {}),
          turns: g1Turns,
          endReason: g1Reason,
          p1: {
            bankSeconds: g1P1Bank,
            initMillis: 380 + Math.round(p1TurnMillis * 1.3),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: Math.max(25, Math.round(p1TurnMillis * 1.5))}
              : {}),
            meanTurnMillis: p1TurnMillis,
            ram: p1Ram,
            cpuCores: p1Cpu,
            ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
            ...(p1TeamLabel ? {team: p1TeamLabel} : {}),
          },
          p2: {
            bankSeconds: g1P2Bank,
            initMillis: 360 + Math.round(p2TurnMillis * 1.3),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: Math.max(25, Math.round(p2TurnMillis * 1.5))}
              : {}),
            meanTurnMillis: p2TurnMillis,
            ram: p2Ram,
            cpuCores: p2Cpu,
            ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
            ...(p2TeamLabel ? {team: p2TeamLabel} : {}),
          },
          viewer: {
            p1: {pokemon: g1P1Pokemon},
            p2: {pokemon: g1P2Pokemon},
          },
        },
        p1: {
          slug: p1.slug,
          name: p1.name,
          version: p1.version,
          bankSeconds: g2P1Bank,
          lastTurnMillis: p1TurnMillis,
          meanTurnMillis: p1TurnMillis,
          ram: p1Ram,
          cpuCores: p1Cpu,
          ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
          ...(p2TeamLabel ? {team: p2TeamLabel} : {}),
        },
        p2: {
          slug: p2.slug,
          name: p2.name,
          version: p2.version,
          bankSeconds: g2P2Bank,
          lastTurnMillis: p2TurnMillis,
          meanTurnMillis: p2TurnMillis,
          ram: p2Ram,
          cpuCores: p2Cpu,
          ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
          ...(p1TeamLabel ? {team: p1TeamLabel} : {}),
        },
      });
    }

    const cpuDelta = ((this.state.matchSeq % 3) - 1) * 0.1;
    const g1Pokemon = buildMockFinishedGamePokemon(
      ladder.format,
      g1,
      g1Reason,
      this.state.matchSeq * 2
    );
    const g2Pokemon = buildMockFinishedGamePokemon(
      ladder.format,
      g2,
      g2Reason,
      this.state.matchSeq * 2 + 1
    );
    const coarseWinHistory = !arena.isLadderPublic(ladder);
    const game1WinHistory = buildMockGameWinHistory({
      format: ladder.format,
      turns: g1Turns,
      outcome: g1,
      endReason: g1Reason,
      salt: this.state.matchSeq * 2,
      coarse: coarseWinHistory,
      p1Slug: p1.slug,
      p2Slug: p2.slug,
    });
    const game2WinHistory = buildMockGameWinHistory({
      format: ladder.format,
      turns: g2Turns,
      outcome: g2,
      endReason: g2Reason,
      salt: this.state.matchSeq * 2 + 1,
      coarse: coarseWinHistory,
      p1Slug: p1.slug,
      p2Slug: p2.slug,
    });
    const p1G1Init = 380 + Math.round(p1TurnMillis * 1.3) + (this.state.matchSeq % 29);
    const p1G2Init = 390 + Math.round(p1TurnMillis * 1.3) + (this.state.matchSeq % 31);
    const p2G1Init = 360 + Math.round(p2TurnMillis * 1.3) + (this.state.matchSeq % 23);
    const p2G2Init = 370 + Math.round(p2TurnMillis * 1.3) + (this.state.matchSeq % 27);
    const hasPreview = ladder.slot === 'sv' || ladder.slot === 'vgc';
    const p1G1Preview = hasPreview ? Math.max(25, Math.round(p1TurnMillis * 1.5) - 6) : 0;
    const p1G2Preview = hasPreview ? Math.max(25, Math.round(p1TurnMillis * 1.5) + 6) : 0;
    const p2G1Preview = hasPreview ? Math.max(25, Math.round(p2TurnMillis * 1.5) + 4) : 0;
    const p2G2Preview = hasPreview ? Math.max(25, Math.round(p2TurnMillis * 1.5) - 4) : 0;
    const g1DurMillis = Math.round(
      (g1Turns * (p1TurnMillis + p2TurnMillis) + p1G1Init + p2G1Init + p1G1Preview + p2G1Preview +
        600) * 1.25
    );
    const g2DurMillis = Math.round(
      (g2Turns * (p1TurnMillis + p2TurnMillis) + p1G2Init + p2G2Init + p1G2Preview + p2G2Preview +
        600) * 1.25
    );
    const matchDurationSeconds = Math.max(1, Math.round((g1DurMillis + g2DurMillis) / 1000));
    const matchPayload: db.CompletedMatchPayload = {
      id: matchId,
      ladderId: ladder.id,
      p1VersionId: p1.versionId,
      p2VersionId: p2.versionId,
      seed: `100,200,300,${this.state.matchSeq}`,
      ...(p1TeamLabel !== undefined ? {p1TeamLabel} : {}),
      ...(p2TeamLabel !== undefined ? {p2TeamLabel} : {}),
      game1Outcome: g1,
      game2Outcome: g2,
      category,
      game1Turns: g1Turns,
      game2Turns: g2Turns,
      game1EndReason: g1Reason,
      game2EndReason: g2Reason,
      p1Game1PeakRam: Math.max(64, p1Ram - 12 - (this.state.matchSeq % 16)),
      p1Game2PeakRam: p1Ram,
      p2Game1PeakRam: p2Ram,
      p2Game2PeakRam: Math.max(64, p2Ram - 16 - (this.state.matchSeq % 20)),
      p1Game1BankSeconds:
        arena.timerSettingsForFormat(ladder.format).startingSeconds - 55 + this.nextInt(55),
      p1Game2BankSeconds:
        arena.timerSettingsForFormat(ladder.format).startingSeconds - 60 + this.nextInt(55),
      p2Game1BankSeconds:
        arena.timerSettingsForFormat(ladder.format).startingSeconds - 58 + this.nextInt(55),
      p2Game2BankSeconds:
        arena.timerSettingsForFormat(ladder.format).startingSeconds - 62 + this.nextInt(55),
      p1Game1InitMillis: p1G1Init,
      p1Game2InitMillis: p1G2Init,
      p2Game1InitMillis: p2G1Init,
      p2Game2InitMillis: p2G2Init,
      ...(hasPreview
        ? {
          p1Game1TeamPreviewMillis: p1G1Preview,
          p1Game2TeamPreviewMillis: p1G2Preview,
          p2Game1TeamPreviewMillis: p2G1Preview,
          p2Game2TeamPreviewMillis: p2G2Preview,
        }
        : {}),
      p1Game1MeanTurnMillis: Math.max(10, p1TurnMillis - 8 + (this.state.matchSeq % 9)),
      p1Game2MeanTurnMillis: Math.max(10, p1TurnMillis + 8 - (this.state.matchSeq % 9)),
      p2Game1MeanTurnMillis: Math.max(10, p2TurnMillis + 6 - (this.state.matchSeq % 7)),
      p2Game2MeanTurnMillis: Math.max(10, p2TurnMillis - 6 + (this.state.matchSeq % 7)),
      p1Game1CpuCores: Math.max(0.1, Math.round((p1Cpu + cpuDelta) * 10) / 10),
      p1Game2CpuCores: Math.max(0.1, Math.round((p1Cpu - cpuDelta) * 10) / 10),
      p2Game1CpuCores: Math.max(0.1, Math.round((p2Cpu - cpuDelta) * 10) / 10),
      p2Game2CpuCores: Math.max(0.1, Math.round((p2Cpu + cpuDelta) * 10) / 10),
      ...(p1Gpu !== undefined
        ? {
          p1Game1GpuPercent: Math.min(100, Math.round((p1Gpu + 1.5) * 10) / 10),
          p1Game2GpuPercent: Math.max(1, Math.round((p1Gpu - 1.5) * 10) / 10),
        }
        : {}),
      ...(p2Gpu !== undefined
        ? {
          p2Game1GpuPercent: Math.max(1, Math.round((p2Gpu - 1.5) * 10) / 10),
          p2Game2GpuPercent: Math.min(100, Math.round((p2Gpu + 1.5) * 10) / 10),
        }
        : {}),
      p1Game1Pokemon: g1Pokemon.p1,
      p1Game2Pokemon: g2Pokemon.p1,
      p2Game1Pokemon: g1Pokemon.p2,
      p2Game2Pokemon: g2Pokemon.p2,
      ...(game1WinHistory ? {game1WinHistory} : {}),
      ...(game2WinHistory ? {game2WinHistory} : {}),
      ...(p1CantMove > 0 || p1Target > 0 || p1Unavail > 0
        ? {
          p1Errors: {
            invalidCantMove: p1CantMove,
            invalidCantSwitch: 0,
            invalidTarget: p1Target,
            invalidOther: 0,
            unavailableChoices: p1Unavail,
          },
        }
        : {}),
      ...(p2CantSwitch > 0 || p2Unavail > 0
        ? {
          p2Errors: {
            invalidCantMove: 0,
            invalidCantSwitch: p2CantSwitch,
            invalidTarget: 0,
            invalidOther: 0,
            unavailableChoices: p2Unavail,
          },
        }
        : {}),
      startedAt: opts.completedAt - matchDurationSeconds,
      game1DurationMillis: g1DurMillis,
      game2DurationMillis: g2DurMillis,
      completedAt: opts.completedAt,
    };

    return this.commitCompletedMatch({
      ladder,
      matchPayload,
      game1Log,
      game2Log,
      shouldEmitLogs,
    });
  }

  private async commitCompletedMatch(opts: {
    ladder: db.LadderRow;
    matchPayload: db.CompletedMatchPayload;
    game1Log?: string;
    game2Log?: string;
    shouldEmitLogs: boolean;
  }): Promise<{matchId: string; archivedLadder: boolean}> {
    const {ladder, matchPayload, game1Log, game2Log, shouldEmitLogs} = opts;
    const toMockLogJson = (
      rawLog: string | undefined,
      suffix: 'a' | 'b',
      turns: number,
      endReason: string
    ): string | undefined => {
      if (!rawLog) return undefined;
      if (rawLog.trimStart().startsWith('{')) return rawLog;
      const lines = rawLog.replace(/\n$/, '').split('\n');
      let p1 = '';
      let p2 = '';
      let winner = '';
      for (const line of lines) {
        if (line.startsWith('|player|p1|')) p1 = line.split('|')[3] ?? '';
        else if (line.startsWith('|player|p2|')) p2 = line.split('|')[3] ?? '';
        else if (line.startsWith('|win|')) winner = line.slice('|win|'.length).trim();
      }
      return protocol.serializeBattleLogJson(
        protocol.buildBattleLogJson({
          roomid: `${matchPayload.id}${suffix}`,
          format: ladder.format,
          simVersion: ladder.version,
          seed: matchPayload.seed,
          p1,
          p2,
          winner,
          turns,
          p1team: [],
          p2team: [],
          score: protocol.computeBattleScoreFromLog(lines, 0, 0),
          log: lines,
          endReason,
          timestamp: matchPayload.completedAt * 1000,
        })
      );
    };
    const serializedG1Log = toMockLogJson(
      game1Log,
      'a',
      matchPayload.game1Turns,
      matchPayload.game1EndReason
    );
    const serializedG2Log = toMockLogJson(
      game2Log,
      'b',
      matchPayload.game2Turns,
      matchPayload.game2EndReason
    );
    const archivedLadder = this.serverUrl
      ? (await this.getArenaClient().completeMatch({
        match: matchPayload,
        ...(serializedG1Log ? {game1Log: serializedG1Log} : {}),
        ...(serializedG2Log ? {game2Log: serializedG2Log} : {}),
      })).archivedLadder
      : this.db.recordCompletedMatch({match: matchPayload}).archivedLadder;
    if (
      !this.serverUrl &&
      shouldEmitLogs &&
      this.publicDir &&
      serializedG1Log &&
      serializedG2Log
    ) {
      const isPublic = archivedLadder || arena.isLadderPublic(ladder);
      if (ladder.team === 'pools' && isPublic) {
        arena.promotePoolsLogs(this.publicDir, ladder.id);
      }
      const ladderDir = isPublic
        ? path.join(this.publicDir, 'arena', 'ladders', ladder.id)
        : path.join(this.publicDir, 'arena', 'ladders', '.private', ladder.id);
      fs.mkdirSync(ladderDir, {recursive: true});
      fs.writeFileSync(
        path.join(ladderDir, `${matchPayload.id}a.log.json`),
        serializedG1Log,
        'utf8'
      );
      fs.writeFileSync(
        path.join(ladderDir, `${matchPayload.id}b.log.json`),
        serializedG2Log,
        'utf8'
      );
    }
    if (archivedLadder) {
      this.syncLadderFileStatuses();
    }
    this.state.featuredBattleId = matchPayload.id;
    return {matchId: matchPayload.id, archivedLadder};
  }

  private selectScheduledCandidate(
    explicitLadders?: readonly db.LadderRow[],
    exploit = 0.45
  ): {
    ladder: db.LadderRow;
    entries: db.LeaderboardEntryView[];
    choice: ratings.NextMatchChoice;
  } | undefined {
    const playableLadders = explicitLadders ?? this.db.getPlayableLadders();
    const liveLadders = playableLadders.filter(
      l => l.status === 'active' || l.status === 'settling'
    );
    const configuredLadderWeightTotal = explicitLadders
      ? 0
      : liveLadders.reduce((sum, l) => sum + (l.matchmakingWeight ?? 0), 0);
    const hasAnyLadderWeight = !explicitLadders && (
      configuredLadderWeightTotal > 0 ||
      liveLadders.some(l => l.matchmakingWeight !== undefined)
    );
    const candidates: Array<{
      ladder: db.LadderRow;
      state: ratings.LadderMatchState;
      entries: db.LeaderboardEntryView[];
    }> = [];
    for (const l of playableLadders) {
      const refreshed = this.db.getLadder(l.id);
      if (!refreshed) continue;
      if (!explicitLadders && refreshed.matchmakingWeight === 0) continue;
      const built = this.buildCandidateLadderState(refreshed);
      if (built) candidates.push({ladder: refreshed, ...built});
    }
    if (!candidates.length) return undefined;

    const ladderWeightEpoch = this.db.getLadderWeightEpoch();
    const scheduleOpts: ratings.ArenaScheduleOptions = explicitLadders
      ? {}
      : {
        ladderWeightEpoch,
        ladderWeightStep: Math.max(0, this.db.getTotalMatchCount() - ladderWeightEpoch),
        configuredLadderWeightTotal,
        hasAnyLadderWeight,
      };
    const schedule = ratings.resolveCrossLadderSchedule(
      candidates.map(c => c.state),
      scheduleOpts
    );
    if (schedule.hasWeights && schedule.weightedBuckets.length === 0) return undefined;

    const choice = ratings.selectNextArenaMatch(
      candidates.map(c => c.state),
      this.state.matchSeq + 1,
      exploit,
      ratings.MATCHMAKING_AGING_RATE,
      ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      scheduleOpts
    );
    const chosen = candidates.find(c => c.ladder.id === choice.ladderId)!;
    return {ladder: chosen.ladder, entries: chosen.entries, choice};
  }

  async playNextScheduledMatch(opts: {
    ladders?: db.LadderRow[];
    completedAt?: number;
    exploit?: number;
    tieRate?: number;
    faultRate?: number;
    emitHeartbeats?: boolean;
  } = {}): Promise<{matchId: string; ladderId: string; archivedLadder: boolean} | undefined> {
    const selected = this.selectScheduledCandidate(opts.ladders, opts.exploit ?? 0.45);
    if (!selected) return undefined;
    const {ladder: chosenLadder, entries, choice} = selected;
    const e1 = entries[choice.agentI];
    const e2 = entries[choice.agentJ];

    const at = opts.completedAt ?? this.state.now;
    const res = await this.executeMatchPair({
      ladder: chosenLadder,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
      },
      completedAt: at,
      tieRate: opts.tieRate,
      faultRate: opts.faultRate,
      emitHeartbeats: opts.emitHeartbeats,
    });
    return {
      matchId: res.matchId,
      ladderId: chosenLadder.id,
      archivedLadder: res.archivedLadder,
    };
  }

  private async playBalancedMatch(opts: {
    ladders?: db.LadderRow[];
    completedAt: number;
    tieRate?: number;
    faultRate?: number;
    emitHeartbeats?: boolean;
  }): Promise<boolean> {
    const targetLadders = (opts.ladders ?? this.db.getPlayableLadders()).filter(l => {
      const cur = this.db.getLadder(l.id);
      if (!cur || (cur.status !== 'active' && cur.status !== 'settling')) return false;
      const active = this.getPlayableActiveEntries(cur);
      return new Set(active.map(e => e.agentId)).size >= Math.max(2, cur.min);
    });
    if (targetLadders.length === 0) return false;

    const chosenLadder = targetLadders.slice().sort(
      (a, b) =>
        (this.state.lastMatchNumberByLadder[a.id] ?? 0) -
        (this.state.lastMatchNumberByLadder[b.id] ?? 0)
    )[0];
    const active = this.getPlayableActiveEntries(chosenLadder);
    const pairCounts = new Map<string, number>();
    for (const p of this.db.getPairAggregatesForLadder(chosenLadder.id)) {
      pairCounts.set(
        `${p.lowVersionId}:${p.highVersionId}`,
        p.ww + p.wt + p.split + p.tl + p.ll
      );
    }

    let bestPair: [typeof active[number], typeof active[number]] | undefined;
    let bestScore = -1;
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i];
        const b = active[j];
        const low = Math.min(a.versionId, b.versionId);
        const high = Math.max(a.versionId, b.versionId);
        const mij = pairCounts.get(`${low}:${high}`) ?? 0;
        const diff = (a.elo - b.elo) / ratings.ELO_SCALE;
        const p = 1 / (1 + Math.exp(-diff));
        const score = (0.35 + 4 * p * (1 - p)) / ((1 + mij) * (1 + mij));
        if (score > bestScore) {
          bestScore = score;
          bestPair = [a, b];
        }
      }
    }
    if (!bestPair) return false;

    const [e1, e2] = bestPair;
    await this.executeMatchPair({
      ladder: chosenLadder,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
      },
      completedAt: opts.completedAt,
      tieRate: opts.tieRate,
      faultRate: opts.faultRate,
      emitHeartbeats: opts.emitHeartbeats,
    });
    return true;
  }

  private async cmdPlay(cmd: Command) {
    const count = cmd.positional[1] !== undefined ? Number(cmd.positional[1]) : 1;
    if (!Number.isFinite(count) || count < 0) throw new Error('Usage: play [<count>] [options]');
    const ladderFlag = getFlag(cmd, 'ladder');
    const overFlag = getFlag(cmd, 'over');
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const faultRateFlag = getFlag(cmd, 'fault-rate');
    const exploitFlag = getFlag(cmd, 'exploit');
    const balanced = hasFlag(cmd, 'balanced');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');

    const ladders = ladderFlag ? this.resolveLadders(ladderFlag) : undefined;
    const startAt = this.state.now;
    const spanSeconds = overFlag ? parseDurationSeconds(overFlag) : 0;
    const exploit = exploitFlag !== undefined ? Number(exploitFlag) : 0.45;
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;
    const faultRate = faultRateFlag !== undefined ? Number(faultRateFlag) : undefined;

    for (let i = 0; i < count; i++) {
      const stepAt = spanSeconds > 0
        ? startAt + Math.floor(((i + 1) * spanSeconds) / count)
        : this.state.now + 1;
      this.setNow(stepAt);
      const played = balanced
        ? await this.playBalancedMatch({
          ladders,
          completedAt: stepAt,
          tieRate,
          faultRate,
          emitHeartbeats,
        })
        : Boolean(await this.playNextScheduledMatch({
          ladders,
          completedAt: stepAt,
          exploit,
          tieRate,
          faultRate,
          emitHeartbeats,
        }));
      if (!played) break;
    }
  }

  private async cmdSettle(cmd: Command) {
    const targetSpec = cmd.positional[1] ?? 'all';
    const maxSteps = Number(getFlag(cmd, 'max') ?? 8000);
    const overFlag = getFlag(cmd, 'over');
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');
    const divisor = Math.max(1, Math.min(maxSteps, 250));
    const stepSeconds = overFlag
      ? Math.max(1, Math.floor(parseDurationSeconds(overFlag) / divisor))
      : 60;
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;

    for (let step = 0; step < maxSteps; step++) {
      const provisionalCandidates: Array<{
        ladder: db.LadderRow;
        active: db.LeaderboardEntryView[];
        provisional: db.LeaderboardEntryView[];
      }> = [];

      for (const l of this.resolveLadders(targetSpec)) {
        const cur = this.db.getLadder(l.id);
        if (!cur || (cur.status !== 'active' && cur.status !== 'settling')) continue;
        const active = this.getPlayableActiveEntries(cur);
        const minNeeded = cur.status === 'settling' ? 2 : Math.max(2, cur.min);
        if (new Set(active.map(e => e.agentId)).size < minNeeded) continue;
        const provisional = active.filter(e => e.rankedAt === undefined);
        if (provisional.length > 0) {
          provisionalCandidates.push({ladder: cur, active, provisional});
        }
      }
      if (provisionalCandidates.length === 0) break;

      provisionalCandidates.sort(
        (a, b) =>
          (this.state.lastMatchNumberByLadder[a.ladder.id] ?? 0) -
          (this.state.lastMatchNumberByLadder[b.ladder.id] ?? 0)
      );
      const chosen = provisionalCandidates[0];
      const u = chosen.provisional.slice().sort((a, b) => b.se - a.se)[0];

      const pairCounts = new Map<string, number>();
      for (const p of this.db.getPairAggregatesForLadder(chosen.ladder.id)) {
        pairCounts.set(
          `${p.lowVersionId}:${p.highVersionId}`,
          p.ww + p.wt + p.split + p.tl + p.ll
        );
      }

      let bestOpp: typeof u | undefined;
      let bestScore = -1;
      for (const cand of chosen.active) {
        if (cand.versionId === u.versionId) continue;
        const low = Math.min(u.versionId, cand.versionId);
        const high = Math.max(u.versionId, cand.versionId);
        const mij = pairCounts.get(`${low}:${high}`) ?? 0;
        const diff = (u.elo - cand.elo) / ratings.ELO_SCALE;
        const p = 1 / (1 + Math.exp(-diff));
        const unsettleBoost = cand.rankedAt === undefined ? 1.5 : 1.0;
        const score = ((0.30 + 4 * p * (1 - p)) * unsettleBoost) / (1 + mij * mij);
        if (score > bestScore) {
          bestScore = score;
          bestOpp = cand;
        }
      }
      if (!bestOpp) break;

      this.setNow(this.state.now + stepSeconds);
      const isLastCheck = step === maxSteps - 1;
      await this.executeMatchPair({
        ladder: chosen.ladder,
        p1: {
          versionId: u.versionId,
          agentId: u.agentId,
          slug: u.agentSlug,
          name: u.agentName,
          version: u.version,
        },
        p2: {
          versionId: bestOpp.versionId,
          agentId: bestOpp.agentId,
          slug: bestOpp.agentSlug,
          name: bestOpp.agentName,
          version: bestOpp.version,
        },
        completedAt: this.state.now,
        tieRate,
        emitHeartbeats: emitHeartbeats && isLastCheck,
      });
    }

    if (emitHeartbeats && this.serverUrl) {
      const ladders = this.resolveLadders(targetSpec);
      this.setNow(this.state.now + stepSeconds);
      await this.playNextScheduledMatch({
        ladders,
        completedAt: this.state.now,
        exploit: 0.45,
        tieRate,
        emitHeartbeats: true,
      });
    }
  }

  private async cmdMatch(cmd: Command) {
    const ladderSpec = cmd.positional[1];
    const p1Spec = cmd.positional[2];
    const p2Spec = cmd.positional[3];
    if (!ladderSpec || !p1Spec || !p2Spec) {
      throw new Error('Usage: match <ladder> <p1>[@<ver>] <p2>[@<ver>] [options]');
    }
    const ladder = this.resolveLadders(ladderSpec)[0];
    const p1 = this.resolveAgentVersion(p1Spec, ladder.id);
    const p2 = this.resolveAgentVersion(p2Spec, ladder.id);
    const count = Number(getFlag(cmd, 'count') ?? 1);
    const overFlag = getFlag(cmd, 'over');
    const span = overFlag ? parseDurationSeconds(overFlag) : 0;
    const startAt = this.state.now;

    const outcomeRaw = getFlag(cmd, 'outcome')?.toUpperCase();
    const forcedOutcome = outcomeRaw && outcomeRaw !== 'AUTO'
      ? parseExplicitOutcome(outcomeRaw)
      : undefined;
    const reason = getFlag(cmd, 'reason');
    const g1Reason = getFlag(cmd, 'g1-reason') ?? reason;
    const g2Reason = getFlag(cmd, 'g2-reason') ?? reason;
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;
    const p1TeamSpec = getFlag(cmd, 'p1-team');
    const p2TeamSpec = getFlag(cmd, 'p2-team');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');

    for (let i = 0; i < count; i++) {
      const stepAt = span > 0
        ? startAt + Math.floor(((i + 1) * span) / count)
        : this.state.now + 1;
      this.setNow(stepAt);
      await this.executeMatchPair({
        ladder,
        p1: {
          versionId: p1.id,
          agentId: p1.agentId,
          slug: p1.agentSlug,
          name: p1.agentName,
          version: p1.version,
          teamSpec: p1TeamSpec,
        },
        p2: {
          versionId: p2.id,
          agentId: p2.agentId,
          slug: p2.agentSlug,
          name: p2.agentName,
          version: p2.version,
          teamSpec: p2TeamSpec,
        },
        completedAt: stepAt,
        tieRate,
        forcedOutcome,
        g1Reason,
        g2Reason,
        emitHeartbeats,
        writeLogs: true,
      });
    }
  }

  private async cmdLive(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'idle') {
      this.state.liveMatch = undefined;
      this.state.liveStale = false;
      if (this.serverUrl) {
        await this.getArenaClient().sendHeartbeat({idle: true});
      }
      return;
    }
    if (sub === 'stale') {
      this.state.liveMatch = undefined;
      this.state.liveStale = true;
      return;
    }
    if (sub === 'match') {
      const ladderSpec = cmd.positional[2];
      const p1Spec = cmd.positional[3];
      const p2Spec = cmd.positional[4];
      if (!ladderSpec || !p1Spec || !p2Spec) {
        throw new Error('Usage: live match <ladder> <p1>[@<ver>] <p2>[@<ver>] [options]');
      }
      const ladder = this.resolveLadders(ladderSpec)[0];
      const p1 = this.resolveAgentVersion(p1Spec, ladder.id);
      const p2 = this.resolveAgentVersion(p2Spec, ladder.id);
      const game: 1 | 2 = Number(getFlag(cmd, 'game') ?? 1) === 2 ? 2 : 1;
      const turn = Number(getFlag(cmd, 'turn') ?? 9);
      const activeSlot: 'p1' | 'p2' = getFlag(cmd, 'active') === 'p2' ? 'p2' : 'p1';
      const g1WinnerRaw = getFlag(cmd, 'g1-winner') ?? 'p1';
      const g1Winner: 'p1' | 'p2' | undefined =
        g1WinnerRaw === 'p2' ? 'p2' : g1WinnerRaw === 'tie' ? undefined : 'p1';
      const g1Turns = Number(getFlag(cmd, 'g1-turns') ?? 11);
      const g1Reason = getFlag(cmd, 'g1-reason') ?? (g1Winner ? 'win' : 'tie');

      let p1Team: string | undefined;
      let p2Team: string | undefined;
      if (ladder.team === 'pools') {
        const pool = this.buildPoolForLadder(ladder);
        const sampled = teams.samplePoolsPair(
          pool,
          p1.agentId,
          p2.agentId,
          this.nextInt,
          ladder.min
        );
        p1Team = this.resolvePoolLabelSpec(ladder, getFlag(cmd, 'p1-team'), sampled.t1Label);
        p2Team = this.resolvePoolLabelSpec(ladder, getFlag(cmd, 'p2-team'), sampled.t2Label);
      }

      const isVgc = ladder.format.toLowerCase().includes('vgc');
      const buildLivePokemon = (side: 'p1' | 'p2'): arena.PokemonHealth[] => {
        if (turn === 0) {
          return Array.from({length: 6}, () => ({percent: 100, color: 'green' as const}));
        }
        if (isVgc) {
          return side === 'p1'
            ? [
              arena.computePokemonHealth(68, 180, ladder.format),
              arena.computePokemonHealth(175, 175, ladder.format),
              arena.computePokemonHealth(0, 175, ladder.format),
              arena.computePokemonHealth(133, 175, ladder.format),
            ]
            : [
              arena.computePokemonHealth(101, 201, ladder.format),
              arena.computePokemonHealth(28, 175, ladder.format),
              arena.computePokemonHealth(0, 175, ladder.format),
              arena.computePokemonHealth(160, 175, ladder.format),
            ];
        }
        return side === 'p1'
          ? [
            arena.computePokemonHealth(85, 220, ladder.format),
            arena.computePokemonHealth(260, 260, ladder.format),
            arena.computePokemonHealth(0, 240, ladder.format),
            arena.computePokemonHealth(218, 260, ladder.format),
            arena.computePokemonHealth(35, 220, ladder.format),
            arena.computePokemonHealth(138, 280, ladder.format),
          ]
          : [
            arena.computePokemonHealth(100, 201, ladder.format),
            arena.computePokemonHealth(0, 240, ladder.format),
            arena.computePokemonHealth(250, 250, ladder.format),
            arena.computePokemonHealth(0, 230, ladder.format),
            arena.computePokemonHealth(170, 250, ladder.format),
            arena.computePokemonHealth(40, 201, ladder.format),
          ];
      };
      const buildFinishedPokemon = (outcome: 'win' | 'loss' | 'tie'): arena.PokemonHealth[] => {
        const size = isVgc ? 4 : 6;
        if (outcome === 'loss') {
          return Array.from({length: size}, () => ({percent: 0, color: 'fainted' as const}));
        }
        if (outcome === 'tie') {
          return isVgc
            ? [
              {percent: 0, color: 'fainted'},
              arena.computePokemonHealth(58, 180, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ]
            : [
              arena.computePokemonHealth(31, 220, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              arena.computePokemonHealth(92, 240, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ];
        }
        return isVgc
          ? [
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(126, 180, ladder.format),
            {percent: 0, color: 'fainted'},
            {percent: 0, color: 'fainted'},
          ]
          : [
            arena.computePokemonHealth(62, 220, ladder.format),
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(240, 240, ladder.format),
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(154, 240, ladder.format),
            {percent: 0, color: 'fainted'},
          ];
      };

      this.state.heartbeatSeq++;
      const matchId = getFlag(cmd, 'id') ?? `${ladder.slot}-live-${this.state.heartbeatSeq}`;
      const timer = arena.timerSettingsForFormat(ladder.format);
      const inc = timer.addPerTurnSeconds;
      let liveLines: string[] | undefined;
      let p1Pokemon: unknown[] | undefined;
      let p2Pokemon: unknown[] | undefined;
      const isPublicLive = arena.isLadderPublic(ladder);
      if (isPublicLive) {
        const seat1Name = game === 2 ? p2.agentName : p1.agentName;
        const seat2Name = game === 2 ? p1.agentName : p2.agentName;
        const t1Packed = samplePackedTournamentTeam(ladder.format, p1.agentId);
        const t2Packed = samplePackedTournamentTeam(ladder.format, p2.agentId + 1);
        const p1Mons = tournaments.parsePackedTeamSpecies(t1Packed);
        const p2Mons = tournaments.parsePackedTeamSpecies(t2Packed);
        const gen = parseFormatGen(ladder.format);
        p1Pokemon = buildSampleSidePokemon('p1', p1Mons, true, gen);
        p2Pokemon = buildSampleSidePokemon('p2', p2Mons, true, gen);
        const fullLog = buildShowdownTournamentLog({
          format: ladder.format,
          p1Name: seat1Name,
          p2Name: seat2Name,
          p1TeamPacked: t1Packed,
          p2TeamPacked: t2Packed,
          outcome: 'W',
        });
        liveLines = fullLog
          .replace(/\n$/, '')
          .split('\n')
          .filter(
            l => !l.startsWith('|-damage|') && !l.startsWith('|faint|') && !l.startsWith('|win|')
          )
          .map(l => (l === '|turn|1' ? `|turn|${turn}` : l));
      }
      const perspective = liveLines ? arena.extractPerspectiveLogs(liveLines) : undefined;
      const p1Ram = p1.smokePeakRam ?? 890;
      const p2Ram = p2.smokePeakRam ?? 1420;
      const p1Bank = Number(getFlag(cmd, 'p1-bank') ?? Math.max(0, timer.startingSeconds - 8));
      const p2Bank = Number(getFlag(cmd, 'p2-bank') ?? Math.max(0, timer.startingSeconds - 22));
      const activeBank = activeSlot === 'p1' ? p1Bank : p2Bank;
      let pick: ratings.MatchPickBreakdown | undefined;
      const mmSnap = arena.buildMatchmakingSnapshot(this.db, {
        scheduler: buildMockSchedulerSnapshot(this.db),
      });
      const mmLadder = mmSnap.playableLadders.find(l => l.id === ladder.id);
      if (mmLadder?.evaluation) {
        const idx1 = mmLadder.agents.findIndex(a => a.versionId === p1.id);
        const idx2 = mmLadder.agents.findIndex(a => a.versionId === p2.id);
        const pair = mmLadder.evaluation.pairs.find(
          p => (p.agentI === idx1 && p.agentJ === idx2) || (p.agentI === idx2 && p.agentJ === idx1)
        );
        if (pair) {
          pick = ratings.toPickBreakdown(pair, mmLadder.aging.multiplier);
        }
      }
      const liveWinHistory = buildMockGameWinHistory({
        format: ladder.format,
        turns: Math.max(1, turn),
        outcome: 'W',
        endReason: 'win',
        salt: p1.agentId * 31 + p2.agentId * 17 + game,
        coarse: !isPublicLive,
        p1Slug: p1.agentSlug,
        p2Slug: p2.agentSlug,
      });
      const latestPt = liveWinHistory?.[liveWinHistory.length - 1];
      const p1LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p1 !== undefined
        ? {
          win: latestPt.p1,
          ...(isPublicLive && latestPt.p1Depth !== undefined ? {depth: latestPt.p1Depth} : {}),
          ...(isPublicLive && latestPt.p1Nodes !== undefined ? {nodes: latestPt.p1Nodes} : {}),
          ...(isPublicLive && latestPt.p1Nps !== undefined ? {nps: latestPt.p1Nps} : {}),
        }
        : undefined;
      const p2LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p2 !== undefined
        ? {
          win: latestPt.p2,
          ...(isPublicLive && latestPt.p2Depth !== undefined ? {depth: latestPt.p2Depth} : {}),
          ...(isPublicLive && latestPt.p2Nodes !== undefined ? {nodes: latestPt.p2Nodes} : {}),
          ...(isPublicLive && latestPt.p2Nps !== undefined ? {nps: latestPt.p2Nps} : {}),
        }
        : undefined;

      const liveMatch: arena.LiveMatch = {
        heartbeatSeq: this.state.heartbeatSeq,
        matchId,
        ladderId: ladder.id,
        slot: ladder.slot,
        format: ladder.format,
        game,
        turn,
        activeSlot,
        ...(pick ? {pick} : {}),
        startedAt: this.state.now - (game === 2 ? 195 : 75),
        turnStartedAt: this.state.now - 4,
        turnBudgetSeconds: Math.min(timer.maxPerTurnSeconds, activeBank),
        incrementSeconds: inc,
        ...(!isPublicLive ? {coarseTelemetry: true} : {}),
        ...(liveWinHistory ? {winHistory: liveWinHistory} : {}),
        ...(game === 2
          ? {
            game1Summary: {
              winnerSlot: g1Winner,
              turns: g1Turns,
              endReason: g1Reason,
              p1: {
                bankSeconds: Math.max(0, timer.startingSeconds - 6),
                initMillis: 740,
                ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
                  ? {teamPreviewMillis: 410}
                  : {}),
                meanTurnMillis: 268,
                ram: Math.max(64, p1Ram - 32),
                cpuCores: 2.8,
                gpuPercent: 91,
                ...(p2Team ? {team: p2Team} : {}),
                pokemon: buildFinishedPokemon(
                  g1Winner === 'p1' ? 'win' : g1Winner === 'p2' ? 'loss' : 'tie'
                ),
              },
              p2: {
                bankSeconds: Math.max(0, timer.startingSeconds - 19),
                initMillis: 790,
                ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
                  ? {teamPreviewMillis: 460}
                  : {}),
                meanTurnMillis: 304,
                ram: Math.max(64, p2Ram - 64),
                cpuCores: 3.4,
                ...(p1Team ? {team: p1Team} : {}),
                pokemon: buildFinishedPokemon(
                  g1Winner === 'p2' ? 'win' : g1Winner === 'p1' ? 'loss' : 'tie'
                ),
              },
            },
          }
          : {}),
        ...(liveLines && perspective
          ? {
            viewer: {
              lines: liveLines,
              p1: {
                lines: perspective.p1Lines,
                ...(p1Pokemon ? {pokemon: p1Pokemon} : {}),
              },
              p2: {
                lines: perspective.p2Lines,
                ...(p2Pokemon ? {pokemon: p2Pokemon} : {}),
              },
            },
          }
          : {}),
        p1: {
          slug: p1.agentSlug,
          name: p1.agentName,
          version: p1.version,
          bankSeconds: p1Bank,
          lastTurnMillis: 290,
          meanTurnMillis: 280,
          ram: p1Ram,
          cpuCores: 2.9,
          gpuPercent: 90,
          ...(p1Team ? {team: p1Team} : {}),
          ...(!isPublicLive ? {pokemon: buildLivePokemon('p1')} : {}),
          ...(p1LiveInfo ? {info: p1LiveInfo} : {}),
        },
        p2: {
          slug: p2.agentSlug,
          name: p2.agentName,
          version: p2.version,
          bankSeconds: p2Bank,
          lastTurnMillis: 340,
          meanTurnMillis: 315,
          ram: p2Ram,
          cpuCores: 3.5,
          ...(p2Team ? {team: p2Team} : {}),
          ...(!isPublicLive ? {pokemon: buildLivePokemon('p2')} : {}),
          ...(p2LiveInfo ? {info: p2LiveInfo} : {}),
        },
      };

      this.state.liveMatch = liveMatch;
      this.state.liveStale = false;
      if (this.serverUrl) {
        await this.getArenaClient().sendHeartbeat(liveMatch);
      }
      return;
    }
    throw new Error(`Unknown live subcommand "${String(sub)}"`);
  }

  private async cmdTournament(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'create') {
      const id = cmd.positional[2];
      const name = getFlag(cmd, 'name');
      const format = getFlag(cmd, 'format');
      if (!id || !name || !format) {
        throw new Error('Usage: tournament create <id> --name <title> --format <fmt> [options]');
      }
      const startsRaw = getFlag(cmd, 'starts');
      const startsAt = startsRaw
        ? parseTimestampSpec(startsRaw, this.state.now, this.state.anchorNow)
        : this.state.now + 7 * 86400;
      const status = (getFlag(cmd, 'status') ?? 'scheduled') as db.TournamentStatus;
      const rawTeam = getFlag(cmd, 'team');
      const team = rawTeam && rawTeam !== 'custom' ? (rawTeam as db.TeamMode) : undefined;
      const defaultRules = /\b(?:bo3|best[- ]of[- ]3)\b/i.test(name)
        ? (format.includes('vgc') ? '["Open Team Sheets","Best-of-3"]' : '["Best-of-3"]')
        : '[]';
      this.db.upsertTournament({
        id,
        name,
        format,
        version: getFlag(cmd, 'version') ?? db.SIM_VERSION,
        team,
        rulesJson: getFlag(cmd, 'rules') ?? defaultRules,
        gamesPerMatchup: Number(getFlag(cmd, 'games') ?? 8),
        batchSize: Number(getFlag(cmd, 'batch') ?? 10),
        parallelTables: Number(getFlag(cmd, 'tables') ?? 2),
        hardware: getFlag(cmd, 'hardware') ?? 'GCP L4 Spot · 16 vCPU · 64 GB RAM',
        status,
        startsAt,
        completedAt: status === 'completed' ? this.state.now : undefined,
      });
      return;
    }

    if (sub === 'enter') {
      const id = cmd.positional[2];
      if (!id || cmd.positional.length < 4) {
        throw new Error('Usage: tournament enter <id> <agent>[@<ver>][=<rating>] ...');
      }
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);

      for (let i = 3; i < cmd.positional.length; i++) {
        const raw = cmd.positional[i];
        const eq = raw.indexOf('=');
        const verSpec = eq > 0 ? raw.slice(0, eq) : raw;
        const eloVal = eq > 0 ? Number(raw.slice(eq + 1)) : undefined;

        let resolved: {id: number; agentId: number; agentSlug: string; version: string};
        try {
          resolved = this.resolveAgentVersion(verSpec);
        } catch {
          const atIdx = verSpec.lastIndexOf('@');
          if (atIdx > 0) {
            const agentPart = verSpec.slice(0, atIdx);
            const verLabel = verSpec.slice(atIdx + 1);
            await this.execCommand(parseCommandTokens([
              'submit',
              agentPart,
              verLabel,
              '--tournament',
              id,
              '--pkg',
              getFlag(cmd, 'pkg') ?? 'oci',
              ...(eloVal !== undefined ? ['--rating', String(eloVal)] : []),
              ...(getFlag(cmd, 'by') ? ['--by', getFlag(cmd, 'by')!] : []),
            ]));
            resolved = this.resolveAgentVersion(verSpec);
          } else {
            throw new Error(`Cannot resolve entrant "${verSpec}" for tournament "${id}"`);
          }
        }

        const existingEntrants = this.db.getTournamentEntrants(id);
        if (!existingEntrants.some(e => e.versionId === resolved.id)) {
          this.db.upsertTournamentEntrant({
            tournamentId: id,
            agentId: resolved.agentId,
            versionId: resolved.id,
            seed: existingEntrants.length + 1,
            elo: 1500,
            se: 350,
            gameWins: 0,
            gameLosses: 0,
            gameTies: 0,
            points: 0,
            sonnebornBerger: 0,
          });
        }
        if (eloVal !== undefined && Number.isFinite(eloVal)) {
          this.setExpectedRating(resolved.id, resolved.agentSlug, `tournament:${id}`, eloVal);
        }
      }
      return;
    }

    if (sub === 'seed') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament seed <id>');
      this.db.seedTournamentEntrants(id);
      return;
    }

    if (sub === 'start') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament start <id>');
      const existingGames = this.db.getTournamentGames(id, 1);
      if (existingGames.length === 0) {
        this.db.seedTournamentEntrants(id);
      }
      this.db.setTournamentStatus(id, 'running', this.state.now);
      if (this.publicDir) {
        syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
      }
      return;
    }

    if (sub === 'play') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament play <id> [--cycles <c>|--games <n>|--all]');
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);
      if (tour.status === 'scheduled') {
        this.db.setTournamentStatus(id, 'running', this.state.now);
      }

      const entrants = this.db.getTournamentEntrants(id)
        .slice()
        .sort((a, b) => a.seed - b.seed || a.versionId - b.versionId);
      if (entrants.length < 2) return;

      const bergerPairs = buildBergerPairings(entrants.length);
      const totalCycles = tour.gamesPerMatchup;
      const fullSchedule: Array<{
        seq: number;
        cycle: number;
        p1: typeof entrants[number];
        p2: typeof entrants[number];
      }> = [];
      let seq = 0;
      for (let c = 1; c <= totalCycles; c++) {
        for (const [idxA, idxB] of bergerPairs) {
          seq++;
          const swap = c % 2 === 0;
          fullSchedule.push({
            seq,
            cycle: c,
            p1: swap ? entrants[idxB] : entrants[idxA],
            p2: swap ? entrants[idxA] : entrants[idxB],
          });
        }
      }

      const existingRrCount = (this.db.db.prepare(
        `SELECT COUNT(*) AS cnt FROM tournament_matches
         WHERE tournament_id = ? AND stage = 'Round Robin'`
      ).get(id) as {cnt: number}).cnt;

      const cyclesFlag = getFlag(cmd, 'cycles');
      const gamesFlag = getFlag(cmd, 'games');
      const playAll = hasFlag(cmd, 'all') || (!cyclesFlag && !gamesFlag);
      const gamesToPlay = playAll
        ? Math.max(0, fullSchedule.length - existingRrCount)
        : cyclesFlag !== undefined
          ? Number(cyclesFlag) * bergerPairs.length
          : Number(gamesFlag ?? 1);

      const slice = fullSchedule.slice(existingRrCount, existingRrCount + gamesToPlay);
      const overFlag = getFlag(cmd, 'over');
      const span = overFlag ? parseDurationSeconds(overFlag) : 0;
      const startAt = this.state.now;
      const tieRate = Number(getFlag(cmd, 'tie-rate') ?? (tour.format.includes('vgc') ? 0 : 0.03));
      const writeLogs = hasFlag(cmd, 'logs');
      const idPrefix = getFlag(cmd, 'id-prefix') ?? `t${id}`;

      const getEntrantExpected = (ent: typeof entrants[number]): number => {
        const direct = this.state.expectedRatings[`v:${ent.versionId}:tournament:${id}`] ??
          this.state.expectedRatings[`a:${ent.agentSlug}:tournament:${id}`];
        if (direct !== undefined) return direct;
        const formatLadder = this.db.getLadders().find(l => l.format === tour.format);
        if (formatLadder) {
          return this.getExpectedRating(ent.versionId, ent.agentSlug, formatLadder.id);
        }
        return this.getExpectedRating(ent.versionId, ent.agentSlug, '*');
      };

      const isMultiGame = tour.bestOf > 1;
      const isVgc = tour.format.includes('vgc');
      const tourTimer = arena.timerSettingsForFormat(tour.format, tour.rules);
      const tourBankBase = Math.max(70, tourTimer.startingSeconds - 80);
      const tourHasPreview =
        isVgc || (!tour.format.includes('random') && /^gen[5-9]/.test(tour.format));
      const buildAndSaveMockGame = async (opts: {
        gameId: string;
        stage: db.TournamentGameStage;
        cycle: number;
        matchupGame: number;
        p1: {entrant: typeof entrants[number]; team: string};
        p2: {entrant: typeof entrants[number]; team: string};
        baseSeed: string;
        seq: number;
        at: number;
        gameTieRate: number;
        shouldEmitLog: boolean;
        table: number;
      }) => {
        const p1Ent = opts.p1.entrant;
        const p2Ent = opts.p2.entrant;
        const p1Team = opts.p1.team;
        const p2Team = opts.p2.team;
        const e1 = getEntrantExpected(p1Ent);
        const e2 = getEntrantExpected(p2Ent);
        const sampleTurns = (out: ratings.GameOutcome) =>
          out === 'T' ? 100 : (isVgc ? 8 + this.nextInt(9) : 24 + this.nextInt(24));

        let outcome: ratings.GameOutcome;
        let games: db.TournamentGameInput[];
        let logs: string[] = [];

        if (isMultiGame) {
          const winsNeeded = Math.floor(tour.bestOf / 2) + 1;
          const outcomes: ratings.GameOutcome[] = [
            this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate),
          ];
          const turnsList: number[] = [sampleTurns(outcomes[0])];
          const p1Banks: number[] = [tourBankBase + this.nextInt(50)];
          const p2Banks: number[] = [Math.max(10, tourBankBase - 10) + this.nextInt(50)];

          const savedRngState = this.state.rngState;
          this.state.rngState =
            ((savedRngState ^ Math.imul(opts.seq + 1, 0x9e3779b9)) >>> 0) || 1;

          let w1 = outcomes[0] === 'W' ? 1 : 0;
          let w2 = outcomes[0] === 'L' ? 1 : 0;
          for (let gn = 2; gn <= tour.bestOf; gn++) {
            if (w1 >= winsNeeded || w2 >= winsNeeded) break;
            const out = this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate);
            outcomes.push(out);
            if (out === 'W') w1++;
            else if (out === 'L') w2++;
          }
          for (let idx = 1; idx < outcomes.length; idx++) {
            turnsList.push(sampleTurns(outcomes[idx]));
          }
          for (let idx = 1; idx < outcomes.length; idx++) {
            const drop = idx === 1 ? 2 : 5 + (idx - 2) * 3;
            p1Banks.push(Math.max(10, tourBankBase - drop) + this.nextInt(50));
            p2Banks.push(Math.max(10, tourBankBase - 10 - drop) + this.nextInt(50));
          }
          this.state.rngState = savedRngState;

          let s1 = 0;
          let s2 = 0;
          for (const out of outcomes) {
            if (out === 'W') {
              s1 += 1;
            } else if (out === 'L') {
              s2 += 1;
            } else {
              s1 += 0.5;
              s2 += 0.5;
            }
          }
          outcome = s1 > s2 ? 'W' : s2 > s1 ? 'L' : 'T';

          const baseP1Mean = 220 + ((p1Ent.versionId * 37 + opts.seq * 13) % 380);
          const baseP2Mean = 240 + ((p2Ent.versionId * 41 + opts.seq * 17) % 380);
          const baseP1Ram = 1850 + ((p1Ent.versionId * 431 + opts.seq * 97) % 8600);
          const baseP2Ram = 2100 + ((p2Ent.versionId * 479 + opts.seq * 113) % 8600);
          const p1Init = 420 + ((p1Ent.versionId * 59 + opts.seq * 19) % 360);
          const p2Init = 440 + ((p2Ent.versionId * 61 + opts.seq * 23) % 360);

          games = outcomes.map((out, idx) => {
            const endReason = out === 'T' ? 'tie-100-turns' : 'win';
            const health = buildMockFinishedGamePokemon(
              tour.format,
              out,
              endReason,
              opts.seq * 7 + idx
            );
            return {
              gameNumber: idx + 1,
              seed: idx === 0 ? opts.baseSeed : `10,${20 + idx},${id},${opts.seq}`,
              outcome: out,
              turns: turnsList[idx],
              endReason,
              p1: {
                bankSeconds: p1Banks[idx],
                initMillis: idx === 0 ? p1Init : 0,
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(baseP1Mean * 1.4) + idx * 7)}
                  : {}),
                meanTurnMillis: Math.max(10, baseP1Mean + (idx === 0 ? -12 : idx === 1 ? 10 : 4)),
                peakRam: Math.max(128, baseP1Ram - (idx === 0 ? 64 : idx === 1 ? 24 : 0)),
                pokemon: health.p1,
              },
              p2: {
                bankSeconds: p2Banks[idx],
                initMillis: idx === 0 ? p2Init : 0,
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(baseP2Mean * 1.4) - idx * 5)}
                  : {}),
                meanTurnMillis: Math.max(10, baseP2Mean + (idx === 0 ? 8 : idx === 1 ? -10 : 3)),
                peakRam: Math.max(128, baseP2Ram - (idx === 0 ? 52 : idx === 1 ? 18 : 0)),
                pokemon: health.p2,
              },
            };
          });

          if (opts.shouldEmitLog) {
            logs = outcomes.map(out => buildShowdownTournamentLog({
              format: tour.format,
              p1Name: p1Ent.agentName,
              p2Name: p2Ent.agentName,
              p1TeamPacked: p1Team,
              p2TeamPacked: p2Team,
              outcome: out,
            }));
          }
        } else {
          outcome = this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate);
          const isSf = opts.stage === 'Superfinal';
          const g = opts.matchupGame;
          const p1Mean = isSf
            ? 250 + ((p1Ent.versionId * 37 + g * 19) % 340)
            : 220 + ((p1Ent.versionId * 37 + opts.seq * 13) % 380);
          const p2Mean = isSf
            ? 270 + ((p2Ent.versionId * 41 + g * 23) % 340)
            : 240 + ((p2Ent.versionId * 41 + opts.seq * 17) % 380);
          const endReason = outcome === 'T' ? 'tie-100-turns' : 'win';
          const health = buildMockFinishedGamePokemon(
            tour.format,
            outcome,
            endReason,
            opts.seq * 5 + g
          );
          games = [
            {
              gameNumber: 1,
              seed: opts.baseSeed,
              outcome,
              endReason,
              turns: isSf ? (isVgc ? 10 : 34) : sampleTurns(outcome),
              p1: {
                bankSeconds: isSf ? tourBankBase + 18 : tourBankBase + this.nextInt(50),
                initMillis: 410 + ((p1Ent.versionId * 53 + (isSf ? g : opts.seq) * 17) % 340),
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(p1Mean * 1.4))}
                  : {}),
                meanTurnMillis: p1Mean,
                peakRam: isSf
                  ? 2400 + ((p1Ent.versionId * 431 + g * 107) % 8200)
                  : 1850 + ((p1Ent.versionId * 431 + opts.seq * 97) % 8600),
                pokemon: health.p1,
              },
              p2: {
                bankSeconds: isSf
                  ? Math.max(10, tourBankBase - 6)
                  : Math.max(10, tourBankBase - 10) + this.nextInt(50),
                initMillis: 430 + ((p2Ent.versionId * 59 + (isSf ? g : opts.seq) * 19) % 340),
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(p2Mean * 1.4))}
                  : {}),
                meanTurnMillis: p2Mean,
                peakRam: isSf
                  ? 2600 + ((p2Ent.versionId * 479 + g * 127) % 8200)
                  : 2100 + ((p2Ent.versionId * 479 + opts.seq * 113) % 8600),
                pokemon: health.p2,
              },
            },
          ];
          if (opts.shouldEmitLog) {
            logs = [
              buildShowdownTournamentLog({
                format: tour.format,
                p1Name: p1Ent.agentName,
                p2Name: p2Ent.agentName,
                p1TeamPacked: p1Team,
                p2TeamPacked: p2Team,
                outcome,
              }),
            ];
          }
        }

        const payload: db.CompletedTournamentGamePayload = {
          id: opts.gameId,
          tournamentId: id,
          stage: opts.stage,
          cycle: opts.cycle,
          matchupGame: opts.matchupGame,
          outcome,
          p1: {versionId: p1Ent.versionId, team: p1Team},
          p2: {versionId: p2Ent.versionId, team: p2Team},
          games,
          completedAt: opts.at,
        };

        const serializedLogs = logs.map((rawLog, idx) => {
          if (rawLog.trimStart().startsWith('{')) return rawLog;
          const gm = games[idx];
          const lines = rawLog.replace(/\n$/, '').split('\n');
          const roomid = !isMultiGame && logs.length === 1
            ? opts.gameId
            : `${opts.gameId}-g${idx + 1}`;
          const p1team = p1Team ? sim.Teams.unpack(p1Team) ?? [] : [];
          const p2team = p2Team ? sim.Teams.unpack(p2Team) ?? [] : [];
          const gmOutcome = gm?.outcome ?? outcome;
          const winnerName = gmOutcome === 'W'
            ? p1Ent.agentName
            : gmOutcome === 'L'
              ? p2Ent.agentName
              : '';
          return protocol.serializeBattleLogJson(
            protocol.buildBattleLogJson({
              roomid,
              format: tour.format,
              simVersion: tour.version,
              seed: gm?.seed ?? opts.baseSeed,
              p1: p1Ent.agentName,
              p2: p2Ent.agentName,
              winner: winnerName,
              turns: gm?.turns ?? 0,
              p1team,
              p2team,
              score: protocol.computeBattleScoreFromLog(lines, p1team.length, p2team.length),
              log: lines,
              endReason: gm?.endReason ?? 'win',
              timestamp: opts.at * 1000,
            })
          );
        });

        if (this.serverUrl) {
          await this.getArenaClient().completeTournamentGame(id, {
            game: payload,
            ...(serializedLogs.length > 0 ? {logs: serializedLogs} : {}),
            table: opts.table,
          });
        } else {
          this.db.upsertTournamentGame({
            ...payload,
            status: 'completed',
          });
          if (opts.shouldEmitLog && this.publicDir && serializedLogs.length > 0) {
            const tourDir = path.join(this.publicDir, 'arena', 'tournaments', id);
            fs.mkdirSync(tourDir, {recursive: true});
            if (!isMultiGame && serializedLogs.length === 1) {
              fs.writeFileSync(
                path.join(tourDir, `${opts.gameId}.log.json`),
                serializedLogs[0],
                'utf8'
              );
            } else {
              for (let idx = 0; idx < serializedLogs.length; idx++) {
                fs.writeFileSync(
                  path.join(tourDir, `${opts.gameId}-g${idx + 1}.log.json`),
                  serializedLogs[idx],
                  'utf8'
                );
              }
            }
          }
        }
      };

      for (let k = 0; k < slice.length; k++) {
        const item = slice[k];
        const at = span > 0
          ? startAt + Math.floor(((k + 1) * span) / Math.max(1, slice.length))
          : this.state.now + 1;
        this.setNow(at);

        const p1Team = samplePackedTournamentTeam(tour.format, item.p1.seed + item.cycle);
        const p2Team = samplePackedTournamentTeam(tour.format, item.p2.seed + item.cycle + 1);
        const gameId = `${idPrefix}-rr-${item.seq}`;
        const shouldEmitLog =
          writeLogs || Boolean(this.serverUrl) || k >= slice.length - 3;

        await buildAndSaveMockGame({
          gameId,
          stage: 'Round Robin',
          cycle: item.cycle,
          matchupGame: item.cycle,
          p1: {entrant: item.p1, team: p1Team},
          p2: {entrant: item.p2, team: p2Team},
          baseSeed: `10,20,${id},${item.seq}`,
          seq: item.seq,
          at,
          gameTieRate: tieRate,
          shouldEmitLog,
          table: (k % Math.max(1, tour.parallelTables)) + 1,
        });
      }

      if (!this.serverUrl) {
        this.db.recomputeTournamentStandings(id, false);
      }

      const sfRaw = getFlag(cmd, 'superfinal');
      if (sfRaw !== undefined) {
        const sfGames = sfRaw === 'true' ? 1 : Math.max(1, Number(sfRaw));
        const ranked = this.db.getTournamentEntrants(id)
          .slice()
          .sort((a, b) => (
            b.points - a.points ||
            b.sonnebornBerger - a.sonnebornBerger ||
            b.elo - a.elo ||
            a.seed - b.seed
          ));
        if (ranked.length >= 2) {
          const top1 = ranked[0];
          const top2 = ranked[1];
          for (let g = 1; g <= sfGames; g++) {
            this.setNow(this.state.now + 60);
            const p1 = g % 2 === 1 ? top1 : top2;
            const p2 = g % 2 === 1 ? top2 : top1;
            const p1Team = samplePackedTournamentTeam(tour.format, g - 1);
            const p2Team = samplePackedTournamentTeam(tour.format, g);
            const sfId = `${idPrefix}-sf${g}`;
            await buildAndSaveMockGame({
              gameId: sfId,
              stage: 'Superfinal',
              cycle: 1,
              matchupGame: g,
              p1: {entrant: p1, team: p1Team},
              p2: {entrant: p2, team: p2Team},
              baseSeed: `10,20,30,${998 + g}`,
              seq: 998 + g,
              at: this.state.now,
              gameTieRate: 0,
              shouldEmitLog: true,
              table: 1,
            });
          }
          if (!this.serverUrl) {
            this.db.recomputeTournamentStandings(id, false);
          }
        }
      }
      return;
    }

    if (sub === 'broadcast') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament broadcast <id> [<p1> <p2> ... | --off]');
      if (hasFlag(cmd, 'off')) {
        this.state.tournamentBroadcast = undefined;
        if (this.serverUrl) {
          await this.getArenaClient().sendTournamentBroadcast(id, {off: true});
        }
        return;
      }
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);
      const entrants = this.db.getTournamentEntrants(id);
      const specs = cmd.positional.slice(3);
      const pairs: Array<[
        {slug: string; name: string; version: string},
        {slug: string; name: string; version: string},
      ]> = [];

      if (specs.length >= 2) {
        for (let i = 0; i + 1 < specs.length; i += 2) {
          const v1 = this.resolveAgentVersion(specs[i]);
          const v2 = this.resolveAgentVersion(specs[i + 1]);
          pairs.push([
            {slug: v1.agentSlug, name: v1.agentName, version: v1.version},
            {slug: v2.agentSlug, name: v2.agentName, version: v2.version},
          ]);
        }
      } else if (entrants.length >= 2) {
        pairs.push([
          {
            slug: entrants[0].agentSlug,
            name: entrants[0].agentName,
            version: entrants[0].version,
          },
          {
            slug: entrants[1].agentSlug,
            name: entrants[1].agentName,
            version: entrants[1].version,
          },
        ]);
        if (entrants.length >= 4) {
          pairs.push([
            {
              slug: entrants[2].agentSlug,
              name: entrants[2].agentName,
              version: entrants[2].version,
            },
            {
              slug: entrants[3].agentSlug,
              name: entrants[3].agentName,
              version: entrants[3].version,
            },
          ]);
        }
      }
      if (!pairs.length) return;

      const cycle = Number(getFlag(cmd, 'cycle') ?? 4);
      const game = Number(getFlag(cmd, 'game') ?? cycle);
      const isDoubles = tour.format.includes('vgc') || tour.format.includes('doubles');
      const isRandom = tour.format.includes('random');
      const gen = parseFormatGen(tour.format);
      const tier = isDoubles
        ? '[Gen 9 Champions] VGC 2026 Reg M-C'
        : isRandom
          ? `[Gen ${gen}] Random Battle`
          : `[Gen ${gen}] OU`;
      const timer = arena.timerSettingsForFormat(tour.format);
      const inc = timer.addPerTurnSeconds;

      const tables: arena.BroadcastTable[] = pairs.map((pr, idx) => {
        const tableNum = idx + 1;
        const p1Team = samplePackedTournamentTeam(tour.format, idx * 2);
        const p2Team = samplePackedTournamentTeam(tour.format, idx * 2 + 1);
        const p1Mons = tournaments.parsePackedTeamSpecies(p1Team);
        const p2Mons = tournaments.parsePackedTeamSpecies(p2Team);
        const lead1 = p1Mons[0] ?? 'Incineroar';
        const lead2 = p2Mons[0] ?? 'Garchomp';
        const turnNum = idx === 0 ? 1 : 3;
        const seriesGame = tour.bestOf > 1 && idx === 0 ? 2 : 1;
        const g1Summary: arena.SeriesGameSummary | undefined = tour.bestOf > 1 && idx === 0
          ? {winnerSlot: 'p1', turns: 8}
          : undefined;
        const seriesLeftHtml = tour.bestOf > 1
          ? `Round Robin · Cycle ${cycle} · Match ${game} · ` +
            `<strong>Game ${seriesGame} / ${tour.bestOf}</strong>` +
            (g1Summary
              ? ` · <span class="muted">G1: ${escapeHtml(pr[0].name)} (8t)</span>`
              : '')
          : `Round Robin · Cycle ${cycle} · Game ${game}`;
        return {
          table: tableNum,
          label: `Table ${tableNum} · ${pr[0].name} vs ${pr[1].name}`,
          idle: false,
          gameId: `live-t${id}-c${cycle}-tb${tableNum}`,
          stage: 'Round Robin',
          cycle,
          matchupGame: game,
          ...(tour.bestOf > 1 ? {bestOf: tour.bestOf, game: seriesGame} : {}),
          ...(g1Summary !== undefined ? {summaries: [g1Summary]} : {}),
          seriesLeftHtml,
          seriesRightHtml:
            `${escapeHtml(pr[0].name)} <code class="muted">${escapeHtml(pr[0].version)}</code>` +
            ` vs ${escapeHtml(pr[1].name)} ` +
            `<code class="muted">${escapeHtml(pr[1].version)}</code>`,
          p1: {
            slug: pr[0].slug,
            name: pr[0].name,
            version: pr[0].version,
            team: p1Team,
            bankSeconds: Math.max(0, timer.startingSeconds - 32 - idx * 8),
            thinking: idx % 2 === 0,
            incrementSeconds: inc,
            pokemon: buildSampleSidePokemon('p1', p1Mons, isRandom, gen),
            info: idx === 0
              ? {win: 0.64, depth: 7, seldepth: 17, nodes: 205000, nps: 99000}
              : {win: 0.58, depth: 6, nodes: 132000, nps: 78000},
          },
          p2: {
            slug: pr[1].slug,
            name: pr[1].name,
            version: pr[1].version,
            team: p2Team,
            bankSeconds: Math.max(0, timer.startingSeconds - 46 - idx * 6),
            thinking: true,
            incrementSeconds: inc,
            pokemon: buildSampleSidePokemon('p2', p2Mons, isRandom, gen),
            ...(idx === 0 ? {info: {win: 0.41, nodes: 38900, nps: 54000}} : {}),
          },
          winHistory: idx === 0
            ? [
              {
                turn: 1, p1: 0.52, p2: 0.49,
                p1Depth: 6, p1Nodes: 112000, p2Nodes: 24100, p1Nps: 84000, p2Nps: 49000,
              },
              {
                turn: 2, p1: 0.56, p2: 0.45,
                p1Depth: 7, p1Nodes: 148000, p2Nodes: 29400, p1Nps: 91000, p2Nps: 51000,
              },
              {
                turn: 3, p1: 0.44, p2: 0.61,
                p1Depth: 8, p1Nodes: 192000, p2Nodes: 44800, p1Nps: 95000, p2Nps: 56000,
              },
              {
                turn: 4, p1: 0.58, p2: 0.47,
                p1Depth: 7, p1Nodes: 176000, p2Nodes: 35200, p1Nps: 97000, p2Nps: 53000,
              },
              {
                turn: 5, p1: 0.64, p2: 0.41,
                p1Depth: 7, p1Nodes: 205000, p2Nodes: 38900, p1Nps: 99000, p2Nps: 54000,
              },
            ]
            : [
              {turn: 1, p1: 0.51},
              {turn: 2, p1: 0.55},
              {turn: 3, p1: 0.58},
            ],
          lines: [
            `|player|p1|${pr[0].name}|1`,
            `|player|p2|${pr[1].name}|2`,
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
            `|turn|${turnNum}`,
          ],
          live: true,
          updatedAt: this.state.now,
        };
      });

      const normalized = arena.normalizeLiveBroadcast(
        {
          tournamentId: id,
          updatedAt: this.state.now,
          tables,
          seriesLeftHtml: tables[0].seriesLeftHtml ?? '',
          seriesRightHtml: tables[0].seriesRightHtml ?? '',
          p1: tables[0].p1!,
          p2: tables[0].p2!,
          lines: tables[0].lines ?? [],
          live: true,
        },
        this.state.now
      );
      this.state.tournamentBroadcast = normalized;
      if (this.serverUrl) {
        const client = this.getArenaClient();
        for (const t of tables) {
          await client.sendTournamentBroadcast(id, {
            table: t.table,
            mode: 'load',
            label: t.label,
            gameId: t.gameId,
            stage: t.stage,
            cycle: t.cycle,
            matchupGame: t.matchupGame,
            game: t.game,
            bestOf: t.bestOf,
            summaries: t.summaries,
            seriesLeftHtml: t.seriesLeftHtml,
            seriesRightHtml: t.seriesRightHtml,
            p1: t.p1,
            p2: t.p2,
            lines: t.lines,
            live: t.live,
          });
        }
      }
      return;
    }

    if (sub === 'complete') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament complete <id> [--archive]');
      this.db.setTournamentStatus(id, 'completed', this.state.now);
      if (this.state.tournamentBroadcast?.tournamentId === id) {
        this.state.tournamentBroadcast = undefined;
      }
      if (this.serverUrl) {
        await this.getArenaClient().sendTournamentBroadcast(id, {off: true});
      }
      if (this.publicDir) {
        syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
      }
      if (hasFlag(cmd, 'archive') && this.publicDir) {
        const archiveBytes = zlib.zstdCompressSync(Buffer.alloc(1024));
        writeFileAtomic(
          path.join(this.publicDir, 'arena', 'tournaments', id, `${id}-replays.tar.zst`),
          archiveBytes
        );
      }
      return;
    }

    throw new Error(`Unknown tournament subcommand "${String(sub)}"`);
  }

  private ensureWikiRepo() {
    if (!this.wikiDir) return;
    fs.mkdirSync(this.wikiDir, {recursive: true});
    if (!fs.existsSync(path.join(this.wikiDir, '.git'))) {
      execFileSync('git', ['init', '-b', 'main'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'user.name', 'pkmn.ai'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'user.email', 'wiki@pkmn.ai'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], {cwd: this.wikiDir});
    }
  }

  private async cmdWiki(cmd: Command) {
    const slug = cmd.positional[1];
    if (!slug) throw new Error('Usage: wiki <slug> (--content <djot> | --file <path>) [options]');
    const by = getFlag(cmd, 'by') ?? 'scheibo';
    const message = getFlag(cmd, 'message') ?? `Update ${slug}`;
    const visibility = getFlag(cmd, 'visibility') as wiki.PageVisibility | undefined;
    const fileFlag = getFlag(cmd, 'file');
    const contentFlag = getFlag(cmd, 'content');
    if (contentFlag === undefined && !fileFlag) {
      throw new Error(`wiki "${slug}" requires --content or --file`);
    }
    const rawBody = fileFlag ? fs.readFileSync(fileFlag, 'utf8') : contentFlag!;

    const via = getFlag(cmd, 'via') ?? 'git';
    if (via === 'http' && this.serverUrl) {
      const cookie = await this.getDeveloperCookie(by);
      const form = new URLSearchParams({
        action: 'save',
        content: rawBody,
        message,
        ...(visibility ? {visibility} : {}),
      });
      const res = await fetch(`${this.serverUrl}/wiki/${wiki.encodeSlug(slug)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie,
        },
        body: form.toString(),
        redirect: 'manual',
      });
      if (res.status >= 400) {
        throw new Error(`POST /wiki/${slug} failed (${res.status})`);
      }
      return;
    }

    const wikiCheck = new wiki.Wiki({
      wikiDir: this.wikiDir,
      projectsFile: this.projectsFile,
      db: this.db,
      push: false,
    });
    const canonical = wikiCheck.resolveSlug(slug);
    if (!wiki.isValidSlug(canonical)) {
      throw new Error(`Invalid wiki slug "${slug}"`);
    }
    if (!wikiCheck.isDeveloper(by)) {
      throw new Error(`GitHub account "${by}" is not a registered developer`);
    }
    if (!wikiCheck.canEdit(by, canonical)) {
      throw new Error(
        `GitHub account "${by}" is not authorized to edit project wiki page "${canonical}"`
      );
    }

    if (!this.wikiDir) return;
    this.ensureWikiRepo();
    const effectiveVisibility = wikiCheck.isProjectPage(canonical)
      ? (visibility ?? wikiCheck.getPageVisibility(canonical))
      : undefined;
    const body = wiki.serializePageContent(rawBody, effectiveVisibility);
    const filename = `${canonical}.dj`;
    const filePath = path.join(this.wikiDir, filename);
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, body, 'utf8');
    const isoDate = new Date(this.state.now * 1000).toISOString();
    const env = {
      ...process.env,
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    };
    execFileSync('git', ['add', filename], {cwd: this.wikiDir, env});
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: this.wikiDir,
      encoding: 'utf8',
    }).trim();
    if (status) {
      execFileSync(
        'git',
        ['commit', `--author=${by} <${by}@users.noreply.github.com>`, '-m', message],
        {cwd: this.wikiDir, env}
      );
    }
  }

  cmdRender(): arena.LiveDocument {
    const liveDoc = this.buildLiveDocument();
    if (this.publicDir) {
      renderViewerPage(this.publicDir);
      syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
    }
    return liveDoc;
  }

  private sampleDecisionMillis(baseMillis: number): number {
    if (baseMillis <= 0) return 0;
    const minFactor = 1 - LIVE_DECISION_JITTER_RATIO;
    const factor = minFactor + this.nextFloat() * (2 * LIVE_DECISION_JITTER_RATIO);
    return Math.round(baseMillis * factor);
  }

  private async emitLiveHeartbeat(liveMatch: arena.LiveMatch, persist = false) {
    this.state.liveMatch = liveMatch;
    this.state.liveStale = false;
    if (this.serverUrl) {
      await this.getArenaClient().sendHeartbeat(liveMatch);
    }
    if (persist) this.saveState();
  }

  private buildActiveLiveGame(opts: {
    sim: Omit<ActiveLiveSim, 'current'>;
    game: 1 | 2;
    outcome: ratings.GameOutcome;
    endReason: string;
    totalTurns: number;
  }): LiveGameSim {
    const {sim: matchSim, game, outcome, endReason, totalTurns} = opts;
    const {ladder} = matchSim;
    const isDoubles = ladder.format.toLowerCase().includes('vgc') ||
      ladder.format.toLowerCase().includes('doubles');
    const isRandom = ladder.format.toLowerCase().includes('random') || ladder.team === 'random';
    const gen = parseFormatGen(ladder.format);
    const hasPreview = formatHasTeamPreview(ladder.format);
    const isPublicLive = arena.isLadderPublic(ladder);
    const battleSize = isDoubles ? 4 : 6;
    const activeCount = isDoubles ? 2 : 1;
    const timer = arena.timerSettingsForFormat(ladder.format);

    const seat1Name = game === 2 ? matchSim.p2.name : matchSim.p1.name;
    const seat2Name = game === 2 ? matchSim.p1.name : matchSim.p2.name;
    const seat1Outcome: ratings.GameOutcome = game === 2
      ? (outcome === 'W' ? 'L' : outcome === 'L' ? 'W' : 'T')
      : outcome;

    const seat1Mons = buildSimMons(ladder.format, matchSim.p1.teamPacked, battleSize, activeCount);
    const seat2Mons = buildSimMons(ladder.format, matchSim.p2.teamPacked, battleSize, activeCount);

    let seat1KoCount: number;
    let seat2KoCount: number;
    let seat1EndsFinal = false;
    let seat2EndsFinal = false;
    if (seat1Outcome === 'T') {
      const s1Alive = 1 + this.nextInt(Math.min(2, battleSize));
      const s2Alive = 1 + this.nextInt(Math.min(2, battleSize));
      seat1KoCount = battleSize - s1Alive;
      seat2KoCount = battleSize - s2Alive;
    } else if (seat1Outcome === 'W') {
      const winnerAlive = 1 + this.nextInt(Math.min(4, battleSize));
      seat1KoCount = battleSize - winnerAlive;
      seat2KoCount = battleSize;
      seat2EndsFinal = true;
    } else {
      const winnerAlive = 1 + this.nextInt(Math.min(4, battleSize));
      seat1KoCount = battleSize;
      seat2KoCount = battleSize - winnerAlive;
      seat1EndsFinal = true;
    }

    const seat1KoTurns = scheduleKoTurns(seat1KoCount, totalTurns, seat1EndsFinal, this.nextInt);
    const seat2KoTurns = scheduleKoTurns(seat2KoCount, totalTurns, seat2EndsFinal, this.nextInt);
    const fullWinHistory = buildMockGameWinHistory({
      format: ladder.format,
      turns: totalTurns,
      outcome,
      endReason,
      salt: matchSim.matchSeq * 2 + (game - 1),
      coarse: !isPublicLive,
      p1Slug: matchSim.p1.slug,
      p2Slug: matchSim.p2.slug,
    });

    const cpuDelta = ((matchSim.matchSeq % 3) - 1) * 0.1;
    const p1Cpu = Math.max(
      0.1,
      Math.round((matchSim.p1.cpuCores + (game === 1 ? cpuDelta : -cpuDelta)) * 10) / 10
    );
    const p2Cpu = Math.max(
      0.1,
      Math.round((matchSim.p2.cpuCores + (game === 1 ? -cpuDelta : cpuDelta)) * 10) / 10
    );
    const p1Gpu = matchSim.p1.gpuPercent !== undefined
      ? Math.max(
        1,
        Math.min(100, Math.round((matchSim.p1.gpuPercent + (game === 1 ? 1.5 : -1.5)) * 10) / 10)
      )
      : undefined;
    const p2Gpu = matchSim.p2.gpuPercent !== undefined
      ? Math.max(
        1,
        Math.min(100, Math.round((matchSim.p2.gpuPercent + (game === 1 ? -1.5 : 1.5)) * 10) / 10)
      )
      : undefined;

    return {
      game,
      format: ladder.format,
      isDoubles,
      isRandom,
      gen,
      hasPreview,
      isPublicLive,
      outcome,
      endReason,
      totalTurns,
      phase: 'init',
      turn: 0,
      stepInTurn: 0,
      resolvedTurn: -1,
      finished: false,
      durationMillis: 0,
      seats: {
        p1: {name: seat1Name, mons: seat1Mons, koTurns: seat1KoTurns},
        p2: {name: seat2Name, mons: seat2Mons, koTurns: seat2KoTurns},
      },
      lines: [],
      p1Lines: [],
      p2Lines: [],
      extractedLineCount: 0,
      fullWinHistory,
      p1: {
        bankSeconds: timer.startingSeconds,
        initMillis: 0,
        lastTurnMillis: 0,
        totalTurnMillis: 0,
        turnCount: 0,
        ram: 64,
        targetRam: matchSim.p1.ram,
        cpuCores: p1Cpu,
        ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
        ...(game === 1
          ? (matchSim.p1.teamLabel !== undefined ? {teamLabel: matchSim.p1.teamLabel} : {})
          : (matchSim.p2.teamLabel !== undefined ? {teamLabel: matchSim.p2.teamLabel} : {})),
      },
      p2: {
        bankSeconds: timer.startingSeconds,
        initMillis: 0,
        lastTurnMillis: 0,
        totalTurnMillis: 0,
        turnCount: 0,
        ram: 64,
        targetRam: matchSim.p2.ram,
        cpuCores: p2Cpu,
        ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
        ...(game === 1
          ? (matchSim.p2.teamLabel !== undefined ? {teamLabel: matchSim.p2.teamLabel} : {})
          : (matchSim.p1.teamLabel !== undefined ? {teamLabel: matchSim.p1.teamLabel} : {})),
      },
    };
  }

  private startActiveLiveSim(
    ladder: db.LadderRow,
    e1: db.LeaderboardEntryView,
    e2: db.LeaderboardEntryView,
    pick?: ratings.MatchPickBreakdown
  ): ActiveLiveSim {
    const matchSeq = this.state.matchSeq + 1;
    const prefix = ladder.slot === 'vgc' ? 'vgc' : ladder.format;
    const matchId = `${prefix}-${String(matchSeq).padStart(7, '0')}`;

    let t1Packed = samplePackedTournamentTeam(ladder.format, matchSeq);
    let t2Packed = samplePackedTournamentTeam(ladder.format, matchSeq + 1);
    let p1TeamLabel: string | undefined;
    let p2TeamLabel: string | undefined;
    if (ladder.team === 'pools') {
      const pool = this.buildPoolForLadder(ladder);
      const sampled = teams.samplePoolsPair(
        pool,
        e1.agentId,
        e2.agentId,
        this.nextInt,
        ladder.min
      );
      t1Packed = sampled.t1Packed;
      t2Packed = sampled.t2Packed;
      p1TeamLabel = sampled.t1Label;
      p2TeamLabel = sampled.t2Label;
    }

    const tieRate = ladder.team === 'harvested' ? 0.025 : 0;
    const rating1 = this.getExpectedRating(e1.versionId, e1.agentSlug, ladder.id);
    const rating2 = this.getExpectedRating(e2.versionId, e2.agentSlug, ladder.id);
    const bias = this.getMatchupBiasElo(
      {versionId: e1.versionId, slug: e1.agentSlug},
      {versionId: e2.versionId, slug: e2.agentSlug, version: e2.version}
    );
    const g1Outcome = this.sampleDavidsonSingleGame(rating1, rating2, bias, tieRate);
    const g2Outcome = this.sampleDavidsonSingleGame(rating1, rating2, bias, tieRate);
    const g1Reason = g1Outcome === 'T' ? 'tie-100-turns' : 'win';
    const g2Reason = g2Outcome === 'T' ? 'tie-100-turns' : 'win';
    const g1Turns = sampleRealisticGameTurns(ladder.format, g1Outcome, this.nextInt);
    const g2Turns = sampleRealisticGameTurns(ladder.format, g2Outcome, this.nextInt);

    const gpuPercentFor = (slug: string, versionId: number): number | undefined => {
      if (slug !== '0-error' && slug !== 'metamon' && slug !== 'pokechamp' && slug !== 'magpie') {
        return undefined;
      }
      return Math.round((68 + ((versionId * 11) % 28)) * 10) / 10;
    };

    const base: Omit<ActiveLiveSim, 'current'> = {
      ladder,
      matchSeq,
      matchId,
      startedAt: this.state.now,
      ...(pick ? {pick} : {}),
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        ram: 720 + ((e1.versionId * 47) % 980),
        cpuCores: Math.round((1.6 + ((e1.versionId * 13) % 46) / 10) * 10) / 10,
        gpuPercent: gpuPercentFor(e1.agentSlug, e1.versionId),
        teamPacked: t1Packed,
        ...(p1TeamLabel !== undefined ? {teamLabel: p1TeamLabel} : {}),
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        ram: 720 + ((e2.versionId * 53) % 980),
        cpuCores: Math.round((1.6 + ((e2.versionId * 17) % 46) / 10) * 10) / 10,
        gpuPercent: gpuPercentFor(e2.agentSlug, e2.versionId),
        teamPacked: t2Packed,
        ...(p2TeamLabel !== undefined ? {teamLabel: p2TeamLabel} : {}),
      },
      game2: {
        outcome: g2Outcome,
        endReason: g2Reason,
        totalTurns: g2Turns,
      },
    };

    const current = this.buildActiveLiveGame({
      sim: base,
      game: 1,
      outcome: g1Outcome,
      endReason: g1Reason,
      totalTurns: g1Turns,
    });
    return {...base, current};
  }

  private buildActiveLiveHeartbeat(
    matchSim: ActiveLiveSim,
    activeSlot?: 'p1' | 'p2'
  ): arena.LiveMatch {
    const {ladder, current: game} = matchSim;
    const timer = arena.timerSettingsForFormat(ladder.format);
    const inc = timer.addPerTurnSeconds;
    const activePlayer = activeSlot === 'p2' ? game.p2 : game.p1;
    const turnBudgetSeconds = game.phase === 'init'
      ? READY_GRACE_SECONDS
      : game.phase === 'preview'
        ? (timer.timeoutAutoChoose
          ? timer.maxFirstTurnSeconds
          : Math.min(timer.maxFirstTurnSeconds, Math.round(activePlayer.bankSeconds)))
        : Math.min(timer.maxPerTurnSeconds, Math.round(activePlayer.bankSeconds));

    const visibleWinHistory = game.resolvedTurn >= 0 && game.fullWinHistory
      ? game.fullWinHistory.filter(pt => pt.turn <= game.resolvedTurn)
      : undefined;
    const latestPt = visibleWinHistory && visibleWinHistory.length > 0
      ? visibleWinHistory[visibleWinHistory.length - 1]
      : undefined;
    const p1LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p1 !== undefined
      ? {
        win: latestPt.p1,
        ...(game.isPublicLive && latestPt.p1Depth !== undefined ? {depth: latestPt.p1Depth} : {}),
        ...(game.isPublicLive && latestPt.p1Nodes !== undefined ? {nodes: latestPt.p1Nodes} : {}),
        ...(game.isPublicLive && latestPt.p1Nps !== undefined ? {nps: latestPt.p1Nps} : {}),
      }
      : undefined;
    const p2LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p2 !== undefined
      ? {
        win: latestPt.p2,
        ...(game.isPublicLive && latestPt.p2Depth !== undefined ? {depth: latestPt.p2Depth} : {}),
        ...(game.isPublicLive && latestPt.p2Nodes !== undefined ? {nodes: latestPt.p2Nodes} : {}),
        ...(game.isPublicLive && latestPt.p2Nps !== undefined ? {nps: latestPt.p2Nps} : {}),
      }
      : undefined;

    const inPreBattle = game.phase === 'init' || game.phase === 'preview';
    const matchP1Mons = game.game === 2 ? game.seats.p2.mons : game.seats.p1.mons;
    const matchP2Mons = game.game === 2 ? game.seats.p1.mons : game.seats.p2.mons;
    const p1Mean = game.p1.turnCount > 0
      ? Math.round(game.p1.totalTurnMillis / game.p1.turnCount)
      : 0;
    const p2Mean = game.p2.turnCount > 0
      ? Math.round(game.p2.totalTurnMillis / game.p2.turnCount)
      : 0;

    let viewer: arena.LiveViewerState | undefined;
    if (game.isPublicLive && game.lines.length > 0) {
      if (game.lines.length > game.extractedLineCount) {
        const delta = arena.extractPerspectiveLogs(game.lines.slice(game.extractedLineCount));
        game.p1Lines.push(...delta.p1Lines);
        game.p2Lines.push(...delta.p2Lines);
        game.extractedLineCount = game.lines.length;
      }
      viewer = {
        lines: [...game.lines],
        p1: {
          lines: [...game.p1Lines],
          pokemon: simMonsToViewerPokemon(
            'p1',
            game.seats.p1.mons,
            game.isRandom,
            game.isDoubles,
            game.gen
          ),
        },
        p2: {
          lines: [...game.p2Lines],
          pokemon: simMonsToViewerPokemon(
            'p2',
            game.seats.p2.mons,
            game.isRandom,
            game.isDoubles,
            game.gen
          ),
        },
      };
    }

    this.state.heartbeatSeq++;
    return {
      heartbeatSeq: this.state.heartbeatSeq,
      matchId: matchSim.matchId,
      ladderId: ladder.id,
      slot: ladder.slot,
      format: ladder.format,
      game: game.game,
      phase: game.phase,
      turn: game.turn,
      ...(activeSlot ? {activeSlot} : {}),
      ...(matchSim.pick ? {pick: matchSim.pick} : {}),
      startedAt: matchSim.startedAt,
      turnStartedAt: this.state.now,
      turnBudgetSeconds,
      incrementSeconds: inc,
      ...(!game.isPublicLive ? {coarseTelemetry: true} : {}),
      ...(visibleWinHistory && visibleWinHistory.length > 0
        ? {winHistory: visibleWinHistory}
        : {}),
      ...(matchSim.game1Summary ? {game1Summary: matchSim.game1Summary} : {}),
      ...(viewer ? {viewer} : {}),
      p1: {
        slug: matchSim.p1.slug,
        name: matchSim.p1.name,
        version: matchSim.p1.version,
        bankSeconds: Math.max(0, Math.round(game.p1.bankSeconds)),
        initMillis: game.p1.initMillis,
        ...(game.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: game.p1.teamPreviewMillis}
          : {}),
        lastTurnMillis: game.p1.lastTurnMillis,
        meanTurnMillis: p1Mean,
        ram: game.p1.ram,
        cpuCores: game.p1.cpuCores,
        ...(game.p1.gpuPercent !== undefined ? {gpuPercent: game.p1.gpuPercent} : {}),
        ...(game.p1.teamLabel !== undefined ? {team: game.p1.teamLabel} : {}),
        ...(!game.isPublicLive
          ? {pokemon: simMonsToHealth(matchP1Mons, ladder.format, inPreBattle, game.finished)}
          : {}),
        ...(p1LiveInfo ? {info: p1LiveInfo} : {}),
      },
      p2: {
        slug: matchSim.p2.slug,
        name: matchSim.p2.name,
        version: matchSim.p2.version,
        bankSeconds: Math.max(0, Math.round(game.p2.bankSeconds)),
        initMillis: game.p2.initMillis,
        ...(game.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: game.p2.teamPreviewMillis}
          : {}),
        lastTurnMillis: game.p2.lastTurnMillis,
        meanTurnMillis: p2Mean,
        ram: game.p2.ram,
        cpuCores: game.p2.cpuCores,
        ...(game.p2.gpuPercent !== undefined ? {gpuPercent: game.p2.gpuPercent} : {}),
        ...(game.p2.teamLabel !== undefined ? {team: game.p2.teamLabel} : {}),
        ...(!game.isPublicLive
          ? {pokemon: simMonsToHealth(matchP2Mons, ladder.format, inPreBattle, game.finished)}
          : {}),
        ...(p2LiveInfo ? {info: p2LiveInfo} : {}),
      },
    };
  }

  private snapshotCompletedSimGame(game: LiveGameSim): CompletedSimGame {
    const matchP1Mons = game.game === 2 ? game.seats.p2.mons : game.seats.p1.mons;
    const matchP2Mons = game.game === 2 ? game.seats.p1.mons : game.seats.p2.mons;
    return {
      outcome: game.outcome,
      turns: game.totalTurns,
      endReason: game.endReason,
      durationMillis: Math.max(1, game.durationMillis),
      p1: {...game.p1},
      p2: {...game.p2},
      p1Pokemon: simMonsToHealth(matchP1Mons, game.format, false, true),
      p2Pokemon: simMonsToHealth(matchP2Mons, game.format, false, true),
      ...(game.fullWinHistory ? {winHistory: game.fullWinHistory} : {}),
      ...(game.lines.length > 0 ? {log: `${game.lines.join('\n')}\n`} : {}),
    };
  }

  private buildGame1Summary(g1: CompletedSimGame): arena.LiveGameSummary {
    const winnerSlot: 'p1' | 'p2' | undefined =
      g1.outcome === 'W' ? 'p1' : g1.outcome === 'L' ? 'p2' : undefined;
    const p1Mean = g1.p1.turnCount > 0
      ? Math.round(g1.p1.totalTurnMillis / g1.p1.turnCount)
      : 0;
    const p2Mean = g1.p2.turnCount > 0
      ? Math.round(g1.p2.totalTurnMillis / g1.p2.turnCount)
      : 0;
    return {
      ...(winnerSlot ? {winnerSlot} : {}),
      turns: g1.turns,
      endReason: g1.endReason,
      p1: {
        bankSeconds: Math.max(0, Math.round(g1.p1.bankSeconds)),
        initMillis: g1.p1.initMillis,
        ...(g1.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: g1.p1.teamPreviewMillis}
          : {}),
        meanTurnMillis: p1Mean,
        ram: g1.p1.ram,
        cpuCores: g1.p1.cpuCores,
        ...(g1.p1.gpuPercent !== undefined ? {gpuPercent: g1.p1.gpuPercent} : {}),
        ...(g1.p1.teamLabel !== undefined ? {team: g1.p1.teamLabel} : {}),
        pokemon: g1.p1Pokemon,
      },
      p2: {
        bankSeconds: Math.max(0, Math.round(g1.p2.bankSeconds)),
        initMillis: g1.p2.initMillis,
        ...(g1.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: g1.p2.teamPreviewMillis}
          : {}),
        meanTurnMillis: p2Mean,
        ram: g1.p2.ram,
        cpuCores: g1.p2.cpuCores,
        ...(g1.p2.gpuPercent !== undefined ? {gpuPercent: g1.p2.gpuPercent} : {}),
        ...(g1.p2.teamLabel !== undefined ? {team: g1.p2.teamLabel} : {}),
        pokemon: g1.p2Pokemon,
      },
    };
  }

  private async completeActiveLiveMatch(matchSim: ActiveLiveSim, g2Result: CompletedSimGame) {
    const g1Result = matchSim.game1Result!;
    const {ladder, p1, p2} = matchSim;
    this.state.matchSeq = Math.max(this.state.matchSeq + 1, matchSim.matchSeq);
    this.state.lastMatchNumberByLadder[ladder.id] = this.state.matchSeq;
    const category = normalizeMatchCategory(g1Result.outcome, g2Result.outcome);
    const p1G1Mean = g1Result.p1.turnCount > 0
      ? Math.round(g1Result.p1.totalTurnMillis / g1Result.p1.turnCount)
      : LIVE_DECISION_INTERVAL_MILLIS;
    const p1G2Mean = g2Result.p1.turnCount > 0
      ? Math.round(g2Result.p1.totalTurnMillis / g2Result.p1.turnCount)
      : LIVE_DECISION_INTERVAL_MILLIS;
    const p2G1Mean = g1Result.p2.turnCount > 0
      ? Math.round(g1Result.p2.totalTurnMillis / g1Result.p2.turnCount)
      : LIVE_DECISION_INTERVAL_MILLIS;
    const p2G2Mean = g2Result.p2.turnCount > 0
      ? Math.round(g2Result.p2.totalTurnMillis / g2Result.p2.turnCount)
      : LIVE_DECISION_INTERVAL_MILLIS;
    const completedAt = Math.max(matchSim.startedAt + 1, this.state.now);
    const shouldEmitLogs = ladder.team === 'random' || ladder.team === 'pools';

    const matchPayload: db.CompletedMatchPayload = {
      id: matchSim.matchId,
      ladderId: ladder.id,
      p1VersionId: p1.versionId,
      p2VersionId: p2.versionId,
      seed: `100,200,300,${matchSim.matchSeq}`,
      ...(p1.teamLabel !== undefined ? {p1TeamLabel: p1.teamLabel} : {}),
      ...(p2.teamLabel !== undefined ? {p2TeamLabel: p2.teamLabel} : {}),
      game1Outcome: g1Result.outcome,
      game2Outcome: g2Result.outcome,
      category,
      game1Turns: g1Result.turns,
      game2Turns: g2Result.turns,
      game1EndReason: g1Result.endReason,
      game2EndReason: g2Result.endReason,
      p1Game1PeakRam: g1Result.p1.ram,
      p1Game2PeakRam: g2Result.p1.ram,
      p2Game1PeakRam: g1Result.p2.ram,
      p2Game2PeakRam: g2Result.p2.ram,
      p1Game1BankSeconds: Math.max(0, Math.round(g1Result.p1.bankSeconds)),
      p1Game2BankSeconds: Math.max(0, Math.round(g2Result.p1.bankSeconds)),
      p2Game1BankSeconds: Math.max(0, Math.round(g1Result.p2.bankSeconds)),
      p2Game2BankSeconds: Math.max(0, Math.round(g2Result.p2.bankSeconds)),
      p1Game1InitMillis: g1Result.p1.initMillis,
      p1Game2InitMillis: g2Result.p1.initMillis,
      p2Game1InitMillis: g1Result.p2.initMillis,
      p2Game2InitMillis: g2Result.p2.initMillis,
      ...(g1Result.p1.teamPreviewMillis !== undefined
        ? {
          p1Game1TeamPreviewMillis: g1Result.p1.teamPreviewMillis,
          p1Game2TeamPreviewMillis: g2Result.p1.teamPreviewMillis ?? g1Result.p1.teamPreviewMillis,
          p2Game1TeamPreviewMillis: g1Result.p2.teamPreviewMillis ?? g1Result.p1.teamPreviewMillis,
          p2Game2TeamPreviewMillis: g2Result.p2.teamPreviewMillis ?? g1Result.p1.teamPreviewMillis,
        }
        : {}),
      p1Game1MeanTurnMillis: p1G1Mean,
      p1Game2MeanTurnMillis: p1G2Mean,
      p2Game1MeanTurnMillis: p2G1Mean,
      p2Game2MeanTurnMillis: p2G2Mean,
      p1Game1CpuCores: g1Result.p1.cpuCores,
      p1Game2CpuCores: g2Result.p1.cpuCores,
      p2Game1CpuCores: g1Result.p2.cpuCores,
      p2Game2CpuCores: g2Result.p2.cpuCores,
      ...(g1Result.p1.gpuPercent !== undefined
        ? {
          p1Game1GpuPercent: g1Result.p1.gpuPercent,
          p1Game2GpuPercent: g2Result.p1.gpuPercent ?? g1Result.p1.gpuPercent,
        }
        : {}),
      ...(g1Result.p2.gpuPercent !== undefined
        ? {
          p2Game1GpuPercent: g1Result.p2.gpuPercent,
          p2Game2GpuPercent: g2Result.p2.gpuPercent ?? g1Result.p2.gpuPercent,
        }
        : {}),
      p1Game1Pokemon: g1Result.p1Pokemon,
      p1Game2Pokemon: g2Result.p1Pokemon,
      p2Game1Pokemon: g1Result.p2Pokemon,
      p2Game2Pokemon: g2Result.p2Pokemon,
      ...(g1Result.winHistory ? {game1WinHistory: g1Result.winHistory} : {}),
      ...(g2Result.winHistory ? {game2WinHistory: g2Result.winHistory} : {}),
      startedAt: matchSim.startedAt,
      game1DurationMillis: g1Result.durationMillis,
      game2DurationMillis: g2Result.durationMillis,
      completedAt,
    };

    await this.commitCompletedMatch({
      ladder,
      matchPayload,
      game1Log: shouldEmitLogs ? g1Result.log : undefined,
      game2Log: shouldEmitLogs ? g2Result.log : undefined,
      shouldEmitLogs,
    });
    this.log(
      `[mock] match complete ${ladder.slot} ${matchSim.matchId} ` +
      `${p1.slug}@${p1.version} vs ${p2.slug}@${p2.version} ` +
      `(${category}, ${g1Result.turns}t/${g2Result.turns}t)`
    );
  }

  private async cmdSimulate(cmd: Command) {
    const stepsArg = cmd.positional[1] !== undefined ? Number(cmd.positional[1]) : undefined;
    const intervalFlag = getFlag(cmd, 'interval');
    const intervalMillis = intervalFlag !== undefined
      ? Number(intervalFlag)
      : LIVE_DECISION_INTERVAL_MILLIS;
    if (!Number.isFinite(intervalMillis) || intervalMillis < 0) {
      throw new Error(`Invalid simulate --interval "${String(intervalFlag)}"`);
    }
    const matchesFlag = getFlag(cmd, 'matches');
    const maxMatches = matchesFlag !== undefined ? Number(matchesFlag) : Number.POSITIVE_INFINITY;
    if (matchesFlag !== undefined && (!Number.isFinite(maxMatches) || maxMatches < 0)) {
      throw new Error(`Invalid simulate --matches "${matchesFlag}"`);
    }
    const ladderFlag = getFlag(cmd, 'ladder');
    const overFlag = getFlag(cmd, 'over');
    const isBounded = stepsArg !== undefined;
    const totalSteps = stepsArg ?? Number.POSITIVE_INFINITY;
    const stepTimeAdvance = overFlag && stepsArg !== undefined && stepsArg > 0
      ? Math.max(1, Math.floor(parseDurationSeconds(overFlag) / stepsArg))
      : 30;

    let activeSleepCancel: (() => void) | undefined;
    const loopState = {running: true};
    const stop = () => {
      loopState.running = false;
      activeSleepCancel?.();
    };
    const sleepMillis = async (millis: number) => {
      if (!loopState.running) return;
      if (this.customSleep) {
        await this.customSleep(millis);
        return;
      }
      if (millis <= 0) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          activeSleepCancel = undefined;
          resolve();
        }, millis);
        activeSleepCancel = () => {
          clearTimeout(timer);
          activeSleepCancel = undefined;
          resolve();
        };
      });
    };
    if (!isBounded) {
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    }

    let activeLive: ActiveLiveSim | undefined;
    let completedLiveMatches = 0;

    const runGenerated = async (commandLine: string) => {
      this.log(`[mock] ${commandLine}`);
      await this.execLine(commandLine);
    };

    const tryRunOrganicEvent = async (allowPlayFallback: boolean): Promise<boolean> => {
      const roll = this.nextFloat();
      const allAgents = this.db.getAllActiveAgents();
      const runningTour = this.db.getRunningTournament();

      if (roll < 0.04 && allAgents.length < 24) {
        const existingSlugs = new Set(allAgents.map(a => a.slug));
        const candidateName = ORGANIC_AGENT_POOL.find(
          n => !existingSlugs.has(slugify(n).toLowerCase())
        );
        if (candidateName) {
          const slug = slugify(candidateName).toLowerCase();
          const baseElo = 1380 + this.nextInt(320);
          await runGenerated(`register "${candidateName}" --logo auto`);
          const openSlots = this.db.getActiveLadders().map(l => l.slot);
          if (openSlots.length > 0) {
            const picked = openSlots[this.nextInt(openSlots.length)];
            await runGenerated(`submit ${slug} 0.1.0 ${picked}=${baseElo}`);
          }
        }
        return true;
      }
      if (roll < 0.11) {
        const activeLadders = this.db.getActiveLadders();
        if (activeLadders.length > 0) {
          const activeById = new Map(activeLadders.map(l => [l.id, l]));
          const eligible = allAgents
            .map(a => ({
              agent: a,
              ladders: this.db.computeAgentLadderStatuses(a.id, this.state.now)
                .filter(s => s.canSubmit && activeById.has(s.ladderId))
                .map(s => activeById.get(s.ladderId)!),
            }))
            .filter(item => item.ladders.length > 0);
          if (eligible.length > 0) {
            const {agent: chosen, ladders: chosenLadders} =
              eligible[this.nextInt(eligible.length)];
            const nextVer = this.nextAutoVersion(chosen.id);
            const targetLadder = chosenLadders[this.nextInt(chosenLadders.length)];
            const prevElo = this.getExpectedRating(0, chosen.slug, targetLadder.id);
            const nextElo = Math.max(1250, Math.min(1850, prevElo - 10 + this.nextInt(35)));
            await runGenerated(
              `submit ${chosen.slug} ${nextVer} ${targetLadder.slot}=${nextElo}`
            );
          }
          return true;
        }
        if (allowPlayFallback) {
          await runGenerated('play 1');
          return true;
        }
        return false;
      }
      if (roll < 0.20 && runningTour) {
        await runGenerated(`tournament play ${runningTour.id} --games 1`);
        await runGenerated(`tournament broadcast ${runningTour.id}`);
        return true;
      }
      return false;
    };

    try {
      for (
        let step = 0;
        loopState.running && step < totalSteps && completedLiveMatches < maxMatches;
        step++
      ) {
        if (isBounded) {
          this.setNow(this.state.now + stepTimeAdvance);
        } else {
          this.setNow(Math.floor(Date.now() / 1000));
        }

        if (!activeLive) {
          const pendingCount = this.serverUrl
            ? (await this.getArenaClient().getPendingSubmissions()).submissions.length
            : this.db.getPendingSubmissions().length;

          if (pendingCount > 0) {
            await runGenerated('smoke all --pass');
            if (!this.serverUrl && this.publicDir) await runGenerated('render');
            if (!isBounded && loopState.running) {
              await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            }
            continue;
          }
        }

        if (!isBounded && !activeLive) {
          const skipOrganic = ladderFlag !== undefined || matchesFlag !== undefined;
          if (!skipOrganic && await tryRunOrganicEvent(false)) {
            if (!this.serverUrl && this.publicDir) await runGenerated('render');
            if (loopState.running) await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            continue;
          }

          const selected = this.selectScheduledCandidate(
            ladderFlag ? this.resolveLadders(ladderFlag) : undefined
          );
          if (selected) {
            const e1 = selected.entries[selected.choice.agentI];
            const e2 = selected.entries[selected.choice.agentJ];
            if (e1.versionId !== e2.versionId) {
              activeLive = this.startActiveLiveSim(
                selected.ladder,
                e1,
                e2,
                selected.choice.breakdown
              );
            }
          }
          if (!activeLive) {
            if (loopState.running) await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            continue;
          }
        }

        if (!isBounded && activeLive) {
          const game = activeLive.current;
          const timer = arena.timerSettingsForFormat(activeLive.ladder.format);
          const activeSlot: 'p1' | 'p2' = game.game === 1
            ? (game.stepInTurn === 0 ? 'p1' : 'p2')
            : (game.stepInTurn === 0 ? 'p2' : 'p1');
          const activePlayer = activeSlot === 'p1' ? game.p1 : game.p2;

          const heartbeat = this.buildActiveLiveHeartbeat(activeLive, activeSlot);
          await this.emitLiveHeartbeat(heartbeat);
          if (!this.serverUrl && this.publicDir) this.cmdRender();

          const waitMillis = this.sampleDecisionMillis(intervalMillis);
          const decisionMillis = intervalMillis > 0
            ? Math.max(1, waitMillis)
            : Math.max(1, this.sampleDecisionMillis(LIVE_DECISION_INTERVAL_MILLIS));
          const stepDesc = game.phase === 'battle' ? `t${game.turn}` : `t0/${game.phase}`;
          this.log(
            `[mock] live ${activeLive.ladder.slot} ${activeLive.matchId} ` +
            `g${game.game} ${stepDesc} ${activeSlot} (${decisionMillis}ms)`
          );

          await sleepMillis(waitMillis);
          if (!loopState.running) break;

          game.durationMillis += decisionMillis;
          activePlayer.lastTurnMillis = decisionMillis;
          if (game.phase === 'init') {
            activePlayer.initMillis = decisionMillis;
            activePlayer.ram = activePlayer.targetRam;
          } else if (game.phase === 'preview') {
            activePlayer.teamPreviewMillis = decisionMillis;
            if (!timer.timeoutAutoChoose) {
              activePlayer.bankSeconds = Math.max(
                1,
                activePlayer.bankSeconds - decisionMillis / 1000
              );
            }
          } else {
            activePlayer.totalTurnMillis += decisionMillis;
            activePlayer.turnCount++;
            activePlayer.bankSeconds = Math.max(
              1,
              activePlayer.bankSeconds - decisionMillis / 1000
            );
          }

          if (game.stepInTurn === 0) {
            game.stepInTurn = 1;
            continue;
          }

          // Both sides completed their decision for this phase/turn.
          game.stepInTurn = 0;
          if (game.phase === 'init') {
            if (game.hasPreview) {
              game.phase = 'preview';
              game.turn = 0;
              game.lines.push(...buildSimLogPreamble(game));
            } else {
              game.phase = 'battle';
              game.turn = 1;
              game.lines.push(...buildSimLogPreamble(game), ...buildSimLogStartLines(game));
            }
            continue;
          }

          if (game.phase === 'preview') {
            game.resolvedTurn = 0;
            game.phase = 'battle';
            game.turn = 1;
            game.lines.push(...buildSimLogStartLines(game));
            continue;
          }

          resolveSimTurn(game, game.turn, this.nextInt);
          if (game.turn < game.totalTurns) {
            game.turn++;
            if (timer.addPerTurnSeconds > 0) {
              game.p1.bankSeconds = Math.min(
                timer.startingSeconds,
                game.p1.bankSeconds + timer.addPerTurnSeconds
              );
              game.p2.bankSeconds = Math.min(
                timer.startingSeconds,
                game.p2.bankSeconds + timer.addPerTurnSeconds
              );
            }
            continue;
          }

          game.finished = true;
          this.setNow(Math.floor(Date.now() / 1000));
          if (game.isPublicLive) {
            await this.emitLiveHeartbeat(this.buildActiveLiveHeartbeat(activeLive), true);
          }
          const completedGame = this.snapshotCompletedSimGame(game);
          if (game.game === 1) {
            activeLive.game1Result = completedGame;
            activeLive.game1Summary = this.buildGame1Summary(completedGame);
            activeLive.current = this.buildActiveLiveGame({
              sim: activeLive,
              game: 2,
              ...activeLive.game2,
            });
            continue;
          }

          await this.completeActiveLiveMatch(activeLive, completedGame);
          await runGenerated('live idle');
          if (!this.serverUrl && this.publicDir) await runGenerated('render');
          activeLive = undefined;
          completedLiveMatches++;
          if (loopState.running && completedLiveMatches < maxMatches) {
            await sleepMillis(this.sampleDecisionMillis(intervalMillis));
          }
          continue;
        }

        // Bounded burst mode (`simulate <steps> [--over <dur>]`): fast deterministic execution.
        if (!await tryRunOrganicEvent(true)) {
          await runGenerated(ladderFlag ? `play 1 --ladder ${ladderFlag}` : 'play 1');
        }

        if (!this.serverUrl && this.publicDir && step === totalSteps - 1) {
          await runGenerated('render');
        }
      }
    } finally {
      if (!isBounded) {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        this.saveState();
      }
    }
  }
}

function normalizeMatchCategory(
  g1: ratings.GameOutcome,
  g2: ratings.GameOutcome
): ratings.MatchCategory {
  return `${g1}${g2}`;
}

function parseExplicitOutcome(raw: string): ratings.MatchCategory {
  const valid = new Set<ratings.MatchCategory>([
    'WW', 'WT', 'TW', 'WL', 'LW', 'TT', 'TL', 'LT', 'LL',
  ]);
  if (!valid.has(raw as ratings.MatchCategory)) {
    throw new Error(
      `Invalid match --outcome "${raw}" (expected WW, WT, TW, WL, LW, TT, TL, LT, or LL)`
    );
  }
  return raw as ratings.MatchCategory;
}

const MOCK_TOURS_DIR = path.join(SCENARIOS_DIR, 'tours');

function copyStaticTours(targetStaticDir: string, overwrite: boolean) {
  if (!fs.existsSync(MOCK_TOURS_DIR)) return;
  const dstDir = path.join(targetStaticDir, 'tours');
  if (path.resolve(MOCK_TOURS_DIR) === path.resolve(dstDir)) return;
  fs.mkdirSync(dstDir, {recursive: true});
  for (const entry of fs.readdirSync(MOCK_TOURS_DIR, {withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.dj')) continue;
    const src = path.join(MOCK_TOURS_DIR, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (overwrite || !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
}

const STATIC_FILES = ['style/index.css', 'projects.bib', 'projects.dj', 'projects.tsx', 'arena.dj'];

export interface SeedOptions {
  db: db.Database;
  publicDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  wikiDir?: string;
  mockDir?: string;
  laddersFile?: string;
  now?: number;
  render?: boolean;
}

export interface SeedResult {
  liveDoc: arena.LiveDocument;
  tournamentBroadcast?: tournaments.LiveBroadcast;
  featuredBattleId: string;
}

export async function seed(options: SeedOptions): Promise<SeedResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);

  const runner = new Runner({
    db: options.db,
    mockDir: options.mockDir,
    staticDir: options.staticDir,
    avatarsDir: options.avatarsDir,
    publicDir: options.render === false ? undefined : options.publicDir,
    wikiDir: options.wikiDir,
    laddersFile: options.laddersFile,
    now,
  });

  await runner.runFile(SEED_SCENARIO);

  // Seed representative Discord community survey responses (including linked Arena competitors
  // and Discord-only community members) for local `/arena/survey/` and visual shots.
  const seedGuildMembers = [
    {id: '300000000000000099', username: 'community_member'},
    {id: '300000000000000101', username: 'draft_enjoyer'},
    {id: '300000000000000102', username: 'classic_ou_fan'},
  ];
  const insertMember = options.db.db.prepare(
    'INSERT OR REPLACE INTO discord_members (id, username, updated_at) VALUES (?, ?, ?)'
  );
  for (const m of seedGuildMembers) {
    insertMember.run(m.id, m.username, now);
  }
  const mockSurveyRows = [
    {
      discordId: '283674461268344832',
      discordUsername: 'pmariglia',
      picks: {
        rby: {level: 'entered', mods: ['blitz', 'limited']},
        adv: {level: 'entered', mods: ['blitz']},
        sv: {level: 'entered', mods: ['blitz', 'teambuilding']},
        rand: {level: 'entered', mods: ['blitz', 'limited']},
        vgc: {level: 'entered', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'support', mods: []},
        gsc: {level: 'interested', mods: ['limited']},
        randdubs: {level: 'interested', mods: ['blitz']},
        'multi-singles': {level: 'support', mods: ['teambuilding']},
        'multi-random-singles': {level: 'support', mods: ['blitz']},
      },
      notes: 'Would love Random Doubles and Blitz events.',
      offset: 3600,
    },
    {
      discordId: '300000000000000001',
      discordUsername: 'jakegrigsby',
      picks: {
        rby: {level: 'entered', mods: []},
        gsc: {level: 'support', mods: []},
        adv: {level: 'entered', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'interested', mods: []},
        sv: {level: 'entered', mods: []},
        'current-singles': {level: 'interested', mods: []},
        'multi-singles': {level: 'support', mods: []},
      },
      notes:
        'Multi-generation singles formats are our main focus, especially if we can reuse one ' +
        'evaluation pipeline across old gens.\nWould also be interested in occasional Blitz ' +
        'side-events if turn clocks stay above 1s.',
      offset: 7200,
    },
    {
      discordId: '300000000000000002',
      discordUsername: 'batistas_dick',
      picks: {
        sv: {level: 'entered', mods: []},
        rand: {level: 'entered', mods: ['blitz']},
        vgc: {level: 'entered', mods: ['blitz', 'draft']},
        randdubs: {level: 'support', mods: ['blitz']},
        'current-doubles': {level: 'support', mods: ['blitz']},
        'multi-doubles': {level: 'interested', mods: []},
        bss: {level: 'interested', mods: []},
      },
      notes: 'In for VGC Blitz and Doubles OU.',
      offset: 10800,
    },
    {
      discordId: '300000000000000101',
      discordUsername: 'draft_enjoyer',
      picks: {
        sv: {level: 'support', mods: ['teambuilding', 'draft']},
        'current-singles': {level: 'interested', mods: ['teambuilding', 'draft']},
        vgc: {level: 'interested', mods: ['draft']},
        bss: {level: 'support', mods: ['blitz']},
      },
      notes: 'Working on a Draft teambuilding agent for SV.',
      offset: 14400,
    },
    {
      discordId: '300000000000000102',
      discordUsername: 'classic_ou_fan',
      picks: {
        rby: {level: 'support', mods: ['limited']},
        gsc: {level: 'support', mods: ['limited']},
        adv: {level: 'support', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'interested', mods: []},
        xy: {level: 'interested', mods: []},
      },
      notes: '',
      offset: 18000,
    },
  ];
  for (const row of mockSurveyRows) {
    options.db.upsertSurveyResponse({
      discordId: row.discordId,
      discordUsername: row.discordUsername,
      responsesJson: JSON.stringify(row.picks),
      notes: row.notes,
      now: now - row.offset,
    });
  }

  const liveDoc = options.render !== false && options.publicDir
    ? runner.cmdRender()
    : runner.buildLiveDocument();

  return {
    liveDoc,
    tournamentBroadcast: runner.state.tournamentBroadcast,
    featuredBattleId: runner.state.featuredBattleId ?? '',
  };
}

const CLI_USAGE = [
  'Usage:',
  '  mock seed [--db <path>] [--public-dir <dir>] [--now <ts>]',
  '  mock [-f <scenario.mock>] [--db <path>] [--server <url>] [--secret <tok>] [--now <ts>]',
  '  mock <command> [args...] [--db <path>] [--server <url>] [--secret <tok>]',
  '  mock < tools/scenarios/seed.mock',
  '',
  'Declarative Commands:',
  '  reset [--seed <n>] [--now <ts>] [--open-ladders]',
  '  time <+dur|-dur|now|now-dur|iso|unix>',
  '  rng <seed>',
  '  register <name> [--owner <gh[:smogon]>...] [--pending|--disabled] [--logo <file|auto>]' +
    ' [--company <name>] [--company-url <url>]',
  '  qualify <agent> | disable <agent> | reassign <gh> <agent|--none> | ' +
    'refund-cooldown <agent> [slot|smoke]',
  '  discord <link|unlink|sync> ...',
  '  ladder <open|status|add|rotate|anchor|teams|archive> ...',
  '  submit <agent> [<ver>] [<ladder>[=<rating>] ...] [--smoke <pass|pending|fail>] ...',
  '  smoke [<agent>[@<ver>]|all] [--pass|--fail] [--error <msg>]',
  '  quarantine <agent>[@<ver>] [--reason <msg>] | unquarantine <agent>[@<ver>]',
  '  play [<count>] [--ladder <ladders>] [--over <dur>] [--tie-rate <p>] [--fault-rate <p>]',
  '  settle [<ladders|all>] [--over <dur>] [--max <n>] [--heartbeats]',
  '  match <ladder> <p1>[@<ver>] <p2>[@<ver>] [--count <n>] [--outcome <cat>] ...',
  '  live <match|idle|stale> ...',
  '  tournament <create|enter|seed|start|play|broadcast|complete> ...',
  '  wiki <slug> [--by <gh>] [--visibility <vis>] (--content <djot> | --file <path>)',
  '  render',
  '  simulate [<steps>] [--interval <millis>] [--matches <n>] [--ladder <ladders>] [--over <dur>]',
].join('\n');

interface GlobalCliFlags {
  scenarioFile?: string;
  dbPath?: string;
  publicDir?: string;
  serverUrl?: string;
  arenaSecret?: string;
  now?: string;
  help: boolean;
  remaining: string[];
}

// Extracts global CLI flags without hijacking subcommand-scoped flags like `wiki --file` or
// `reset --now`: `-f`/`--file` is only global before the first command token, and `--now` is only
// global before a command or for `mock seed`.
export function extractGlobalCliFlags(argv: string[]): GlobalCliFlags {
  const out: GlobalCliFlags = {help: false, remaining: []};
  const globalTokens: string[] = [];
  let commandToken: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flagName = arg.startsWith('--')
      ? (eq > 2 ? arg.slice(2, eq) : arg.slice(2))
      : undefined;

    const isAlwaysGlobalValue =
      flagName === 'db' || flagName === 'public-dir' || flagName === 'server' ||
      flagName === 'secret';
    const isLeadingFile = !commandToken && (arg === '-f' || flagName === 'file');
    const isGlobalNow = (!commandToken || commandToken === 'seed') && flagName === 'now';
    const isLeadingHelp = !commandToken && (arg === '-h' || arg === '--help');

    if (isLeadingHelp) {
      globalTokens.push(arg);
    } else if (isAlwaysGlobalValue || isLeadingFile || isGlobalNow) {
      if (eq < 0 && i + 1 < argv.length) {
        // Inline value so negative durations like `--now -2d` are not misread as short flags.
        const canonical = arg === '-f' ? '--file' : arg;
        globalTokens.push(`${canonical}=${argv[++i]}`);
      } else {
        globalTokens.push(arg);
      }
    } else {
      if (!commandToken && !arg.startsWith('-')) commandToken = arg;
      out.remaining.push(arg);
    }
  }

  const {values} = parseNodeArgs({
    args: globalTokens,
    options: {
      file: {type: 'string', short: 'f'},
      db: {type: 'string'},
      'public-dir': {type: 'string'},
      server: {type: 'string'},
      secret: {type: 'string'},
      now: {type: 'string'},
      help: {type: 'boolean', short: 'h', default: false},
    },
    allowPositionals: false,
    strict: true,
  });

  out.scenarioFile = values.file;
  out.dbPath = values.db;
  out.publicDir = values['public-dir'];
  out.serverUrl = values.server;
  out.arenaSecret = values.secret;
  out.now = values.now;
  out.help = values.help;
  return out;
}

export async function run(argv: string[]): Promise<void> {
  const globalFlags = extractGlobalCliFlags(argv);
  const firstToken = globalFlags.remaining[0];

  if (globalFlags.help || firstToken === 'help') {
    console.log(CLI_USAGE);
    return;
  }

  const isSeedAlias = firstToken === 'seed' && !globalFlags.scenarioFile;
  const scenarioFile = isSeedAlias ? SEED_SCENARIO : globalFlags.scenarioFile;
  const readingStdin = !scenarioFile && globalFlags.remaining.length === 0 && !process.stdin.isTTY;

  if (!scenarioFile && globalFlags.remaining.length === 0 && !readingStdin) {
    console.log(CLI_USAGE);
    return;
  }

  const dbPath = globalFlags.dbPath ?? db.DB_PATH;
  const publicDir = globalFlags.publicDir ?? render.PUBLIC_DIR;
  const useMockDir = !globalFlags.dbPath;
  const mockRoot = useMockDir
    ? root('.mock')
    : fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-'));

  if (isSeedAlias) {
    if (dbPath !== ':memory:') {
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${dbPath}${suffix}`, {force: true});
      }
    }
    if (useMockDir) {
      fs.rmSync(mockRoot, {recursive: true, force: true});
      fs.mkdirSync(mockRoot, {recursive: true});
    }
  }

  const staticDir = useMockDir ? path.join(mockRoot, 'static') : mockRoot;
  const avatarsDir = path.join(staticDir, 'avatars');
  const laddersFile = useMockDir
    ? path.join(mockRoot, 'ladders.yml')
    : root('config', 'ladders.yml');
  const wikiDir = useMockDir ? path.join(mockRoot, 'wiki') : undefined;
  const wallNow = Math.floor(Date.now() / 1000);
  const nowOverride = globalFlags.now
    ? parseTimestampSpec(globalFlags.now, wallNow, wallNow)
    : undefined;

  const database = new db.Database(dbPath, nowOverride !== undefined ? {now: nowOverride} : {});
  try {
    if (isSeedAlias && !globalFlags.serverUrl) {
      await seed({
        db: database,
        mockDir: useMockDir ? mockRoot : undefined,
        staticDir,
        avatarsDir,
        publicDir,
        wikiDir,
        laddersFile,
        now: nowOverride,
        render: true,
      });
      console.log(`Seeded mock Arena DB at ${dbPath} and rendered pages into ${publicDir}`);
      return;
    }

    const runner = new Runner({
      db: database,
      mockDir: useMockDir ? mockRoot : undefined,
      staticDir,
      avatarsDir,
      publicDir,
      wikiDir,
      laddersFile,
      now: nowOverride,
      serverUrl: globalFlags.serverUrl,
      arenaSecret: globalFlags.arenaSecret ?? process.env.ARENA_SECRET,
      sessionSecret: process.env.SESSION_SECRET,
      log: line => console.log(line),
    });

    if (scenarioFile) {
      await runner.runFile(scenarioFile);
      if (isSeedAlias) {
        console.log(`Seeded mock Arena DB at ${dbPath} and rendered pages into ${publicDir}`);
      }
      return;
    }

    if (readingStdin) {
      const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
      let acc = '';
      let lineNo = 0;
      for await (const line of rl) {
        lineNo++;
        const trimmed = line.trim();
        if (!acc && (!trimmed || trimmed.startsWith('#'))) continue;
        if (line.endsWith('\\') && !line.endsWith('\\\\')) {
          acc += `${line.slice(0, -1)} `;
          continue;
        }
        acc += line;
        const tokens = tokenize(acc);
        acc = '';
        if (tokens.length > 0) {
          await runner.execCommand(parseCommandTokens(tokens, lineNo, tokens.join(' ')));
          runner.saveState();
        }
      }
      if (acc.trim()) {
        const tokens = tokenize(acc);
        if (tokens.length > 0) {
          await runner.execCommand(parseCommandTokens(tokens, lineNo, tokens.join(' ')));
          runner.saveState();
        }
      }
      return;
    }

    await runner.execTokens(globalFlags.remaining);
  } finally {
    database.close();
    if (!useMockDir) {
      fs.rmSync(mockRoot, {recursive: true, force: true});
    }
  }
}

if (require.main === module) {
  require('source-map-support').install();
  run(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
