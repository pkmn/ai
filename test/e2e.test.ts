import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import {chromium} from 'playwright-core';
import polka from 'polka';

import {Database} from '../db';
import {createStaticHtmlMiddleware} from '../server';
import * as account from '../server/account';
import * as admin from '../server/admin';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import {bundleClient} from '../server/bundle';
import * as discord from '../server/discord';
import * as render from '../server/render';
import * as survey from '../server/survey';
import * as teams from '../server/teams';
import * as viewer from '../server/viewer';
import {root} from '../static/util';
import * as teamMetric from '../teams';
import * as mock from '../tools/mock';

const RUN_SLOW_TESTS = Boolean(process.env.CI || process.env.RUN_SLOW_TESTS);

const E2E_ARENA_SECRET = 'e2e-arena-hmac-secret-32-bytes-min';
const E2E_AUTH: auth.Config = {
  sessionSecret: 'e2e-session-secret-32-bytes-minimum',
  github: {
    clientId: 'e2e-github-client-id',
    clientSecret: 'e2e-github-client-secret',
  },
  discord: {
    clientId: '689315793569447954',
    clientSecret: 'e2e-discord-client-secret',
  },
};

const DISCORD_CONFIG: discord.Config = {
  guild: '689316505560809576',
  competitor: '1568629775122309210',
  staff: ['513513270670262284'],
  ladders: {},
};

describe('pools team sampling', () => {
  const agent1Teams = mock.generateValidVgcTeams(20, 0);
  const agent2Teams = mock.generateValidVgcTeams(20, 1);
  const agent3Teams = mock.generateValidVgcTeams(20, 2);
  const agent4Teams = mock.generateValidVgcTeams(20, 3);

  afterEach(() => {
    teams.clearReferencePoolCache();
  });

  test('samplePoolsPair rejects pools with fewer than 4 distinct agents', () => {
    const twoAgentPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: '0 ERROR', teams: agent1Teams},
      {agentId: 2, agentName: 'Foul Play', teams: agent2Teams},
    ], 'gen9championsvgc2026regmc');
    expect(() => teams.samplePoolsPair(twoAgentPool, 1, 2, mock.createRng(1)))
      .toThrow(/min >= 4/);

    const threeAgentPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: '0 ERROR', teams: agent1Teams},
      {agentId: 2, agentName: 'Foul Play', teams: agent2Teams},
      {agentId: 3, agentName: "Mew's Truck", teams: agent3Teams},
    ], 'gen9championsvgc2026regmc');
    expect(() => teams.samplePoolsPair(threeAgentPool, 1, 2, mock.createRng(1)))
      .toThrow(/min >= 4/);
  });

  test('samplePoolsPair deals at most 1 team from active competitors per match', () => {
    const fourAgentPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: '0 ERROR', teams: agent1Teams},
      {agentId: 2, agentName: 'Foul Play', teams: [agent1Teams[0], ...agent2Teams.slice(1)]},
      {agentId: 3, agentName: "Mew's Truck", teams: [agent1Teams[1], ...agent3Teams.slice(1)]},
      {agentId: 4, agentName: 'Metamon', teams: agent4Teams},
    ], 'gen9championsvgc2026regmc');
    const byPacked = new Map(fourAgentPool.map(e => [e.canonicalPacked, e]));
    const rng = mock.createRng(42);

    for (let trial = 0; trial < 400; trial++) {
      const pair = teams.samplePoolsPair(fourAgentPool, 1, 2, rng);
      expect(pair.t1Packed).not.toBe(pair.t2Packed);

      const e1 = byPacked.get(pair.t1Packed)!;
      const e2 = byPacked.get(pair.t2Packed)!;
      expect(e1.speciesIds).not.toEqual(e2.speciesIds);
      expect(e1.owners.has(1) && e1.owners.has(2)).toBe(false);
      expect(e2.owners.has(1) && e2.owners.has(2)).toBe(false);
      for (const owner of e1.owners) {
        expect(e2.owners.has(owner)).toBe(false);
      }

      const activeCount =
        (e1.owners.has(1) || e1.owners.has(2) ? 1 : 0) +
        (e2.owners.has(1) || e2.owners.has(2) ? 1 : 0);
      expect(activeCount).toBeLessThanOrEqual(1);
      expect(pair.t1Label.startsWith('P1:')).toBe(e1.owners.has(1));
      expect(pair.t1Label.startsWith('P2:')).toBe(e1.owners.has(2));
      expect(pair.t2Label.startsWith('P1:')).toBe(e2.owners.has(1));
      expect(pair.t2Label.startsWith('P2:')).toBe(e2.owners.has(2));
    }
  });

  test('samplePoolsPair deals two third-party teams on intra-project matches', () => {
    const fourAgentPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: '0 ERROR', teams: agent1Teams},
      {agentId: 2, agentName: 'Foul Play', teams: agent2Teams},
      {agentId: 3, agentName: "Mew's Truck", teams: agent3Teams},
      {agentId: 4, agentName: 'Metamon', teams: agent4Teams},
    ], 'gen9championsvgc2026regmc');
    const byPacked = new Map(fourAgentPool.map(e => [e.canonicalPacked, e]));
    const rng = mock.createRng(77);

    for (let trial = 0; trial < 100; trial++) {
      const selfPair = teams.samplePoolsPair(fourAgentPool, 1, 1, rng);
      expect(byPacked.get(selfPair.t1Packed)!.owners.has(1)).toBe(false);
      expect(byPacked.get(selfPair.t2Packed)!.owners.has(1)).toBe(false);
      expect(selfPair.t1Label).toMatch(/^[0-9a-f]{12}$/);
      expect(selfPair.t2Label).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  test('parsePoolTeamLabel extracts optional P1/P2 owner prefix from pool labels', () => {
    expect(teams.parsePoolTeamLabel(undefined)).toEqual({});
    expect(teams.parsePoolTeamLabel('P1')).toEqual({knownTo: 'P1'});
    expect(teams.parsePoolTeamLabel('P2')).toEqual({knownTo: 'P2'});
    expect(teams.parsePoolTeamLabel('P1:16d479804e3d')).toEqual({
      knownTo: 'P1',
      hash: '16d479804e3d',
    });
    expect(teams.parsePoolTeamLabel('P2:16d479804e3d')).toEqual({
      knownTo: 'P2',
      hash: '16d479804e3d',
    });
    expect(teams.parsePoolTeamLabel('b7b8bb1cbc73')).toEqual({hash: 'b7b8bb1cbc73'});
  });

  test('redactPoolTeamLabel strips hashes while preserving P1/P2 provenance', () => {
    expect(teams.redactPoolTeamLabel('P1:16d479804e3d')).toBe('P1');
    expect(teams.redactPoolTeamLabel('P2:16d479804e3d')).toBe('P2');
    expect(teams.redactPoolTeamLabel('P1')).toBe('P1');
    expect(teams.redactPoolTeamLabel('b7b8bb1cbc73')).toBeUndefined();
    expect(teams.redactPoolTeamLabel(undefined)).toBeUndefined();
  });

  test('buildPoolAuthorsByHash maps canonical team hashes to sorted submitter names', () => {
    const format = 'gen9championsvgc2026regmc';
    const pool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: 'Foul Play', teams: [agent1Teams[0]]},
      {agentId: 2, agentName: '0 ERROR', teams: [agent1Teams[0], agent2Teams[0]]},
    ], format);
    const sharedHash = teams.hashTeam(pool[0].canonicalPacked);
    const secondHash = teams.hashTeam(pool[1].canonicalPacked);
    const authors = teams.buildPoolAuthorsByHash([
      {agentName: 'Foul Play', teams: [{packed: agent1Teams[0]}]},
      {agentName: '0 ERROR', teams: [{packed: agent1Teams[0]}, {packed: agent2Teams[0]}]},
    ], format);
    expect(authors.get(sharedHash)).toBe('0 ERROR, Foul Play');
    expect(authors.get(secondHash)).toBe('0 ERROR');

    const shinyVariant = agent1Teams[0].replace(/Level: 50/g, 'Level: 50\nShiny: Yes');
    const dedupeAuthors = teams.buildPoolAuthorsByHash([
      {agentName: 'Foul Play', teams: [{packed: agent1Teams[0]}]},
      {agentName: '0 ERROR', teams: [{packed: shinyVariant}]},
    ], format);
    expect(dedupeAuthors.get(sharedHash)).toBe('0 ERROR, Foul Play');
  });

  test('humanizePackedTeam preserves Gen 1-2 zero EVs and Gen 2-8 extra fields', () => {
    const rbyZeroAtk =
      'Alakazam|||none|psychic,recover,thunderwave,seismictoss||252,0,252,252,252,252|||||';
    expect(teams.humanizePackedTeam(rbyZeroAtk, 'gen1ou')).toContain('|252,0,252,252,252,252|');
    const rbyDefaultEvs =
      'Alakazam|||none|psychic,recover,thunderwave,seismictoss|||||||';
    expect(teams.humanizePackedTeam(rbyDefaultEvs, 'gen1ou')).toContain('||');

    const gen8Extras =
      'Charizard||heavydutyboots|solarpower|flamethrower,airslash,roost,focusblast|' +
      'Timid|,,,252,4,252||,0,,,,|||120,Ice,pokeball,G,8';
    const humanizedGen8 = teams.humanizePackedTeam(gen8Extras, 'gen8ou');
    expect(humanizedGen8).toContain('|120,Ice,Poke Ball,G,8');
  });

  test('setDistance recomputes accurately after mutating set properties in place', () => {
    const dex = teamMetric.getDex('gen9ou');
    const setA = {
      species: 'pikachu',
      item: 'lightball',
      ability: 'static',
      moves: ['thunderbolt', 'surf', 'voltswitch', 'grassknot'],
    };
    const setB = {...setA, moves: [...setA.moves]};
    expect(teamMetric.setDistance(dex, setA, setB, 100)).toBe(0);
    setB.item = 'choicespecs';
    expect(teamMetric.setDistance(dex, setA, setB, 100)).toBeGreaterThan(0);
  });

  test('buildCanonicalTeamPool deduplicates cosmetic forme, shiny, gender, or Lv100 sets', () => {
    const gastroWest =
      'Gastrodon|gastrodon|leftovers|stormdrain|earthpower,icebeam,protect,recover|' +
      'Calm|252,,,4,252,|M||||';
    const gastroEast =
      'Gastrodon-East||leftovers|stormdrain|earthpower,icebeam,protect,recover|' +
      'Calm|252,,,4,252,|F||S||';
    const cosmeticPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: 'A1', teams: [gastroWest]},
      {agentId: 2, agentName: 'A2', teams: [gastroEast]},
    ], 'gen9ou');
    expect(cosmeticPool).toHaveLength(1);
    expect([...cosmeticPool[0].owners]).toEqual([1, 2]);

    const vgcL50 = agent1Teams[0];
    const vgcL100ShinyF = vgcL50
      .replace(/Level: 50/g, 'Level: 100\nShiny: Yes')
      .replace(/^([A-Za-z0-9-]+) @/gm, '$1 (F) @');
    const vgcDedupePool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: 'A1', teams: [vgcL50]},
      {agentId: 2, agentName: 'A2', teams: [vgcL100ShinyF]},
    ], 'gen9championsvgc2026regmc');
    expect(vgcDedupePool).toHaveLength(1);
    expect([...vgcDedupePool[0].owners]).toEqual([1, 2]);
  });

  test('canonSpecies collapses cosmetic formes while preserving distinct ability formes', () => {
    const gen9Dex = teamMetric.getDex('gen9ou');
    expect(teamMetric.canonSpecies(gen9Dex, 'Gastrodon-East')).toBe('gastrodon');
    expect(teamMetric.canonSpecies(gen9Dex, 'Sinistcha-Masterpiece')).toBe('sinistcha');
    expect(teamMetric.canonSpecies(gen9Dex, 'Maushold-Four')).toBe('maushold');
    expect(teamMetric.canonSpecies(gen9Dex, 'Meowstic-F')).toBe('meowsticf');
    expect(teamMetric.canonSpecies(gen9Dex, 'Toxtricity-Low-Key')).toBe('toxtricitylowkey');
    expect(teamMetric.canonSpecies(gen9Dex, 'Squawkabilly-Yellow')).toBe('squawkabillyyellow');
    expect(teamMetric.canonSpecies(gen9Dex, 'Basculin-White-Striped'))
      .toBe('basculinwhitestriped');
    expect(teamMetric.canonSpecies(gen9Dex, 'Greninja-Bond')).toBe('greninjabond');
    expect(teamMetric.canonSpecies(gen9Dex, 'Rockruff-Dusk')).toBe('rockruffdusk');
  });

  test('validateCompetitorTeamsIncremental requires 4 moves only when learnset >= 4', () => {
    const vgcL50 = agent1Teams[0];
    const threeMovePaste = vgcL50.replace(/\n- [^\n]+/, '');
    const threeMoveRes = teams.validateCompetitorTeamsIncremental(
      [threeMovePaste],
      {format: 'gen9championsvgc2026regmc', pools: [], teams: 1}
    );
    expect(threeMoveRes.newlySavedCount).toBe(0);
    expect(threeMoveRes.rejections[0]?.reason).toMatch(/must have 4 moves \(found 3\)/);

    const shinyPaste = vgcL50.replace('Level: 50', 'Level: 50\nShiny: Yes');
    const shinyRes = teams.validateCompetitorTeamsIncremental(
      [shinyPaste],
      {format: 'gen9championsvgc2026regmc', pools: [], teams: 1}
    );
    expect(shinyRes.complete).toBe(true);
    expect(shinyRes.allSaved[0]).toContain('|S|');

    const dittoOuPaste = [
      'Ditto @ Choice Scarf\nAbility: Imposter\nEVs: 252 HP / 4 Atk / 252 Def\n' +
      'Relaxed Nature\nIVs: 0 Spe\n- Transform',
      'Great Tusk @ Heavy-Duty Boots\nAbility: Protosynthesis\nEVs: 252 Atk / 4 SpD / 252 Spe\n' +
      'Jolly Nature\n- Headlong Rush\n- Ice Spinner\n- Rapid Spin\n- Close Combat',
      'Kingambit @ Leftovers\nAbility: Supreme Overlord\nEVs: 252 HP / 252 Atk / 4 SpD\n' +
      'Adamant Nature\n- Kowtow Cleave\n- Sucker Punch\n- Swords Dance\n- Iron Head',
      'Gholdengo @ Air Balloon\nAbility: Good as Gold\nEVs: 252 SpA / 4 SpD / 252 Spe\n' +
      'Timid Nature\nIVs: 0 Atk\n- Make It Rain\n- Shadow Ball\n- Nasty Plot\n- Recover',
      'Dragapult @ Choice Specs\nAbility: Infiltrator\nEVs: 252 SpA / 4 SpD / 252 Spe\n' +
      'Timid Nature\n- Draco Meteor\n- Shadow Ball\n- Flamethrower\n- U-turn',
      'Gliscor @ Toxic Orb\nAbility: Poison Heal\nEVs: 244 HP / 252 SpD / 12 Spe\n' +
      'Careful Nature\n- Earthquake\n- Protect\n- Spikes\n- Toxic',
    ].join('\n\n');
    const dittoRes = teams.validateCompetitorTeamsIncremental(
      [dittoOuPaste],
      {format: 'gen9ou', pools: [], teams: 1}
    );
    expect(dittoRes.complete).toBe(true);
  });

  test('validateCompetitorTeamsIncremental clamps Level 100 to 50 on Champions VGC teams', () => {
    const level100Paste = agent1Teams[0].replace(/Level: 50/g, 'Level: 100');
    const res = teams.validateCompetitorTeamsIncremental(
      [level100Paste],
      {format: 'gen9championsvgc2026regmc', pools: [], teams: 1}
    );
    expect(res.complete).toBe(true);
    expect(res.allSaved[0]).not.toContain('|100|');
    expect(res.allSaved[0]).toContain('|50|');
  });

  test('teamDistance stays symmetric across unequal team sizes or double-Protect movesets', () => {
    const dex = teamMetric.getDex('gen9ou');
    const sixSets = teamMetric.parseTeam(dex, agent1Teams[0]);
    const fourSets = sixSets.slice(0, 4);
    expect(teamMetric.teamDistance(dex, fourSets, sixSets, 50)).toBe(2);
    expect(teamMetric.teamDistance(dex, sixSets, fourSets, 50)).toBe(2);

    const setA = {
      species: 'incineroar',
      item: 'sitrusberry',
      ability: 'intimidate',
      moves: ['Protect', 'Detect', 'Fake Out', 'Flare Blitz'],
    };
    const setB = {
      species: 'incineroar',
      item: 'sitrusberry',
      ability: 'intimidate',
      moves: ['Protect', 'Spiky Shield', 'Fake Out', 'Parting Shot'],
    };
    expect(teamMetric.setDistance(dex, setA, setA, 50)).toBe(0);
    expect(teamMetric.setDistance(dex, setA, setB, 50)).toBeCloseTo(
      ((0.50 * 0.25) / 1.10) * teamMetric.sameSpeciesCap(dex),
      6
    );
  });

  test('resolveTournamentTeamPool withholds unarchived pools ladder rosters', () => {
    const memDb = new Database(':memory:');
    try {
      memDb.syncLaddersFromYaml([
        '- id: vgc-live',
        '  slot: vgc',
        '  name: VGC Live',
        '  format: gen9championsvgc2026regmc',
        '  version: 0.11.0',
        '  team: pools',
        '  min: 4',
        '  teams: 1',
      ].join('\n'), 1000);
      memDb.syncProjectsFromYaml([
        '- name: Secret VGC',
        '  arena:',
        '    owners: [alice]',
      ].join('\n'), undefined, 1000);
      memDb.setAgentLadders('secret-vgc', ['vgc'], 1000);
      const ag = memDb.getAgentBySlug('secret-vgc')!;
      const sub = memDb.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/secret.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['vgc-live'],
        teamsByLadder: {'vgc-live': [agent1Teams[0]]},
        now: 1000,
      });
      memDb.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1001});

      expect(
        arena.resolveTournamentTeamPool(memDb, {
          format: 'gen9championsvgc2026regmc',
          team: 'pools',
        })
      ).toEqual([]);

      memDb.setLadderStatus('vgc-live', 'archived', 2000);
      expect(
        arena.resolveTournamentTeamPool(memDb, {
          format: 'gen9championsvgc2026regmc',
          team: 'pools',
        })
      ).toEqual([agent1Teams[0]]);
    } finally {
      memDb.close();
    }
  });

  test('samplePoolsPair achieves 2/N per-agent plus 1/(N*K) per-slot uniformity', () => {
    for (const nAgents of [4, 5]) {
      const kTeams = 4;
      const syntheticPool: teams.CanonicalPoolEntry[] = [];
      for (let agentId = 1; agentId <= nAgents; agentId++) {
        for (let slot = 1; slot <= kTeams; slot++) {
          syntheticPool.push({
            canonicalPacked: `packed-agent-${agentId}-slot-${slot}`,
            speciesIds: [
              `sp-${agentId}-${slot}-1`, `sp-${agentId}-${slot}-2`, `sp-${agentId}-${slot}-3`,
              `sp-${agentId}-${slot}-4`, `sp-${agentId}-${slot}-5`, `sp-${agentId}-${slot}-6`,
            ],
            owners: new Set([agentId]),
          });
        }
      }
      const lookup = new Map(syntheticPool.map(e => [e.canonicalPacked, e]));
      const agentCounts = new Map<number, number>();
      const t1Counts = new Map<string, number>();
      const t2Counts = new Map<string, number>();
      const unifRng = mock.createRng(1000 + nAgents);
      const trials = 8_000;
      for (let t = 0; t < trials; t++) {
        const sampled = teams.samplePoolsPair(syntheticPool, 1, 2, unifRng);
        t1Counts.set(sampled.t1Packed, (t1Counts.get(sampled.t1Packed) ?? 0) + 1);
        t2Counts.set(sampled.t2Packed, (t2Counts.get(sampled.t2Packed) ?? 0) + 1);
        for (const packed of [sampled.t1Packed, sampled.t2Packed]) {
          const ownerId = [...lookup.get(packed)!.owners][0];
          agentCounts.set(ownerId, (agentCounts.get(ownerId) ?? 0) + 1);
        }
      }
      const expectedAgentProb = 2 / nAgents;
      for (let agentId = 1; agentId <= nAgents; agentId++) {
        const observed = (agentCounts.get(agentId) ?? 0) / trials;
        expect(Math.abs(observed - expectedAgentProb)).toBeLessThan(0.02);
      }
      const expectedSlotProb = 1 / (nAgents * kTeams);
      for (const entry of syntheticPool) {
        const obs1 = (t1Counts.get(entry.canonicalPacked) ?? 0) / trials;
        const obs2 = (t2Counts.get(entry.canonicalPacked) ?? 0) / trials;
        expect(Math.abs(obs1 - expectedSlotProb)).toBeLessThan(0.01);
        expect(Math.abs(obs2 - expectedSlotProb)).toBeLessThan(0.01);
      }
    }
  });

  test('buildPoolsBalance computes signed L1 deltas across version order and merges teamUses',
    () => {
      const pairs = [
        {lowVersionId: 10, highVersionId: 20, lowKnown: 3, highKnown: 1},
        {lowVersionId: 10, highVersionId: 30, lowKnown: 0, highKnown: 1},
        {lowVersionId: 20, highVersionId: 30, lowKnown: 2, highKnown: 0},
      ];
      const fwd = teams.buildPoolsBalance({
        p1VersionId: 10,
        p2VersionId: 20,
        pairAggregates: pairs,
        roster: [
          {teams: ['team-dup', 'team-a'], teamUses: [1, 4]},
          {teams: ['team-dup'], teamUses: [3]},
        ],
      });
      // Pair (10,20): +2; v10 overall = (3-1) + (0-1) = +1; v20 overall = -(3-1) + (2-0) = 0.
      expect(fwd.pairKnownDelta).toBe(2);
      expect(fwd.p1KnownDelta).toBe(1);
      expect(fwd.p2KnownDelta).toBe(0);
      expect(fwd.teamUses?.get(teams.hashTeam('team-dup'))).toBe(3);
      expect(fwd.teamUses?.get(teams.hashTeam('team-a'))).toBe(4);

      // Reversed (p1VersionId > p2VersionId) flips pairKnownDelta sign and swaps p1/p2 deltas.
      const rev = teams.buildPoolsBalance({
        p1VersionId: 20,
        p2VersionId: 10,
        pairAggregates: pairs,
        roster: [{teams: ['team-a']}],
      });
      expect(rev.pairKnownDelta).toBe(-2);
      expect(rev.p1KnownDelta).toBe(0);
      expect(rev.p2KnownDelta).toBe(1);
      expect(rev.teamUses).toBeUndefined();
    });

  test('samplePoolsPair L1 breaks pairwise and global own/opp skew deterministically', () => {
    const makeTeam = (id: number) =>
      Array.from({length: 6}, (_, s) => `L1Sp${id}_${s}|||overgrow|tackle|||||||50|`).join(']');
    const pool = teams.buildCanonicalTeamPool([1, 2, 3, 4].map(id => ({
      agentId: id,
      agentName: `Agent ${id}`,
      teams: [makeTeam(id)],
    })), 'gen9championsvgc2026regmc');
    const fixedZero = () => 0;

    // pairKnownDelta > 0 -> B gets own team (P2:...), never A.
    const bFavored = teams.samplePoolsPair(pool, 1, 2, fixedZero, 4, {
      pairKnownDelta: 1,
      p1KnownDelta: -5,
      p2KnownDelta: 5,
    });
    expect(bFavored.t1Label.startsWith('P2:')).toBe(true);

    // pairKnownDelta < 0 -> A gets own team (P1:...).
    const aFavored = teams.samplePoolsPair(pool, 1, 2, fixedZero, 4, {
      pairKnownDelta: -1,
      p1KnownDelta: 5,
      p2KnownDelta: -5,
    });
    expect(aFavored.t1Label.startsWith('P1:')).toBe(true);

    // pairKnownDelta === 0 -> tie-break on p1KnownDelta vs p2KnownDelta.
    const globalAFavored = teams.samplePoolsPair(pool, 1, 2, fixedZero, 4, {
      pairKnownDelta: 0,
      p1KnownDelta: -1,
      p2KnownDelta: 1,
    });
    expect(globalAFavored.t1Label.startsWith('P1:')).toBe(true);

    const globalBFavored = teams.samplePoolsPair(pool, 1, 2, fixedZero, 4, {
      pairKnownDelta: 0,
      p1KnownDelta: 2,
      p2KnownDelta: 1,
    });
    expect(globalBFavored.t1Label.startsWith('P2:')).toBe(true);
  });

  test('samplePoolsPair L2 prioritizes per-version and global deficits including sameAgent', () => {
    const makeTeam = (id: number) =>
      Array.from({length: 6}, (_, s) => `L2Sp${id}_${s}|||overgrow|tackle|||||||50|`).join(']');
    const pool = teams.buildCanonicalTeamPool([1, 2, 3, 4, 5].map(id => ({
      agentId: id,
      agentName: `Agent ${id}`,
      teams: [makeTeam(id)],
    })), 'gen9championsvgc2026regmc');
    const ownersOf = (packed: string) =>
      [...pool.find(e => e.canonicalPacked === packed)!.owners][0];

    // vDef tie within DEFICIT_EPS (1e-6) between rosters 3 and 4 -> globalRosterDeficit picks 4.
    const seq = [4, 0, 0, 0, 0, 0]; // roll=4 => {C1, C2} at N=5
    let idx = 0;
    const picked = teams.samplePoolsPair(pool, 1, 2, () => seq[idx++] ?? 0, 4, {
      pairKnownDelta: 0,
      p1KnownDelta: 0,
      p2KnownDelta: 0,
      p1RosterDeficit: {3: 0.5, 4: 0.5, 5: 0.9},
      p2RosterDeficit: {3: 0.5, 4: 0.5 + 1e-9, 5: 0.2},
      globalRosterDeficit: {3: -1, 4: 2, 5: 0},
    });
    expect([ownersOf(picked.t1Packed), ownersOf(picked.t2Packed)].sort()).toEqual([4, 5]);

    // sameAgent=true excludes agent 1 and picks top-2 third parties (3 and 5).
    const mirror = teams.samplePoolsPair(pool, 1, 1, () => 0, 4, {
      pairKnownDelta: 0,
      p1KnownDelta: 0,
      p2KnownDelta: 0,
      p1RosterDeficit: {1: 10, 2: -1, 3: 2, 4: 0, 5: 3},
      p2RosterDeficit: {1: 10, 2: -1, 3: 2, 4: 0, 5: 3},
    });
    expect([ownersOf(mirror.t1Packed), ownersOf(mirror.t2Packed)].sort()).toEqual([3, 5]);
    expect(mirror.t1Label).not.toContain(':');
    expect(mirror.t2Label).not.toContain(':');
  });

  test('samplePoolsPair L3 prefers least-used teams and falls through on species collision', () => {
    const teamWith = (prefix: string) =>
      Array.from({length: 6}, (_, s) => `${prefix}${s}|||overgrow|tackle|||||||50|`).join(']');
    const sharedSpecies = teamWith('Collide');
    const aLow = `${sharedSpecies}`;
    const aHigh = teamWith('AHigh');
    const cLow = sharedSpecies.replace('tackle', 'scratch'); // same 6 species -> collides with aLow
    const cHigh = teamWith('CHigh');
    const pool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: 'A1', teams: [aLow, aHigh]},
      {agentId: 2, agentName: 'A2', teams: [teamWith('B')]},
      {agentId: 3, agentName: 'A3', teams: [cLow, cHigh]},
      {agentId: 4, agentName: 'A4', teams: [teamWith('D')]},
    ], 'gen9championsvgc2026regmc');
    const teamUses = new Map<string, number>([
      [teams.hashTeam(aLow), 0],
      [teams.hashTeam(aHigh), 2],
      [teams.hashTeam(cLow), 0],
      [teams.hashTeam(cHigh), 1],
    ]);

    // roll=0 + pairKnownDelta=-1 picks A (agent 1) + C (agent 3). aLow & cLow both have 0 uses
    // but share all 6 species, so L3 falls through to cHigh (1 use) paired with aLow (0 uses).
    const sampled = teams.samplePoolsPair(pool, 1, 2, () => 0, 4, {
      pairKnownDelta: -1,
      p1KnownDelta: 0,
      p2KnownDelta: 0,
      p1RosterDeficit: {3: 5, 4: 0},
      p2RosterDeficit: {3: 5, 4: 0},
      teamUses,
    });
    expect([sampled.t1Packed, sampled.t2Packed].sort()).toEqual([aLow, cHigh].sort());

    // When balanced rosters have zero valid pairs (all 6 species collide), fall back to
    // randomized `attempt >= 1`.
    const degPool = teams.buildCanonicalTeamPool([
      {agentId: 1, agentName: 'A1', teams: [aLow]},
      {agentId: 2, agentName: 'A2', teams: [teamWith('B')]},
      {agentId: 3, agentName: 'A3', teams: [cLow]},
      {agentId: 4, agentName: 'A4', teams: [teamWith('D')]},
    ], 'gen9championsvgc2026regmc');
    const fallback = teams.samplePoolsPair(degPool, 1, 2, mock.createRng(7), 4, {
      pairKnownDelta: -1,
      p1KnownDelta: 0,
      p2KnownDelta: 0,
      p1RosterDeficit: {3: 5, 4: 0},
      p2RosterDeficit: {3: 5, 4: 0},
      teamUses,
    });
    expect(fallback.t1Packed).not.toBe(fallback.t2Packed);
  });

  test('samplePoolsPair L1+L2+L3 balances own/opp, third-party exposure, and 10-team cycling',
    () => {
      const db = new Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLadders(undefined, 1_760_000_000);
        db.db.prepare("UPDATE ladders SET status = 'active'").run();
        const vgc = db.getLadders().find(l => l.slot === 'vgc')!;

        const addAgent = (id: number, slug: string, vId: number, now: number) => {
          db.db.prepare(
            `INSERT INTO agents (id, slug, name, status, updated_at)
             VALUES (?, ?, ?, 'qualified', ?)`
          ).run(id, slug, `Agent ${id}`, now);
          db.db.prepare(
            `INSERT INTO agent_versions (
               id, agent_id, version, package, url, sha256, smoke_status,
               submitted_at, activated_at
             ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', ?, ?)`
          ).run(vId, id, `https://example.com/${slug}`, `sha-${id}`, now, now);
          db.db.prepare(
            `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
             VALUES (?, ?, 'champion', ?)`
          ).run(vgc.id, vId, now);
          const rosterTeams: string[] = [];
          for (let k = 1; k <= 10; k++) {
            // Packed strings with distinct species so isSameSpeciesSix never collides across slots.
            const mons = Array.from(
              {length: 6},
              (_, s) => `Sp${id}_${k}_${s}|||overgrow|tackle|||||||50|`
            );
            rosterTeams.push(mons.join(']'));
          }
          db.replaceSavedTeams(vgc.id, id, rosterTeams, now);
          db.db.prepare(
            `UPDATE agent_ladder_teams SET status = 'active'
             WHERE ladder_id = ? AND agent_id = ?`
          ).run(vgc.id, id);
        };

        const versions: Array<{vId: number; agentId: number}> = [];
        for (let i = 1; i <= 4; i++) {
          addAgent(i, `a${i}`, i * 10, 1_760_000_000);
          versions.push({vId: i * 10, agentId: i});
        }

        const rng = mock.createRng(202611);
        let postUnquarantineUses = 0;
        let lateJoinerFirst20Uses = 0;

        for (let m = 1; m <= 160; m++) {
          const ts = 1_760_000_000 + m * 60;
          // Late joiner #5 enters at match 50.
          if (m === 50) {
            addAgent(5, 'a5', 50, ts);
            versions.push({vId: 50, agentId: 5});
          }
          // Agent 2 quarantined at match 80, unquarantined at match 120.
          if (m === 80) {
            db.db.prepare(
              `UPDATE ladder_entries SET role = 'quarantined'
               WHERE ladder_id = ? AND version_id = 20`
            ).run(vgc.id);
            db.db.prepare(
              'UPDATE agent_versions SET smoke_status = \'quarantined\' WHERE id = 20'
            ).run();
          }
          if (m === 120) {
            db.db.prepare(
              `UPDATE ladder_entries SET role = 'champion'
               WHERE ladder_id = ? AND version_id = 20`
            ).run(vgc.id);
            db.db.prepare(
              'UPDATE agent_versions SET smoke_status = \'passed\' WHERE id = 20'
            ).run();
          }

          const playable = versions.filter(v => !(m >= 80 && m < 120 && v.agentId === 2));
          const i1 = rng(playable.length);
          let i2 = rng(playable.length - 1);
          if (i2 >= i1) i2++;
          const p1 = playable[i1];
          const p2 = playable[i2];

          const playableRoster = db.getPlayableRosterForLadder(vgc.id, 'active');
          const snapRoster = playableRoster.map(r => ({
            agentId: r.agentId,
            agentName: r.agentName,
            teams: r.teams.map(t => t.packed),
            teamUses: r.teams.map(t => t.uses),
          }));
          const pool = teams.buildCanonicalTeamPool(snapRoster, vgc.format);
          const pairAggs = db.getPairAggregatesForLadder(vgc.id);
          const exposure = db.getPoolRosterExposureForLadder(
            vgc.id,
            playable.map(v => v.vId)
          );
          const balance = teams.buildPoolsBalance({
            p1VersionId: p1.vId,
            p2VersionId: p2.vId,
            pairAggregates: pairAggs,
            poolExposure: exposure,
            roster: snapRoster,
            format: vgc.format,
          });
          const sampled = teams.samplePoolsPair(pool, p1.agentId, p2.agentId, rng, 4, balance);

          const lookup = new Map(pool.map(e => [e.canonicalPacked, e]));
          const r1Owner = [...lookup.get(sampled.t1Packed)!.owners][0];
          const r2Owner = [...lookup.get(sampled.t2Packed)!.owners][0];
          if (m >= 50 && m < 70 && (r1Owner === 5 || r2Owner === 5)) {
            lateJoinerFirst20Uses++;
          }
          if (m >= 120 && m < 140 && (r1Owner === 2 || r2Owner === 2)) {
            postUnquarantineUses++;
          }

          db.recordCompletedMatch({
            match: {
              id: `vgc-bal-${m}`,
              ladderId: vgc.id,
              p1VersionId: p1.vId,
              p2VersionId: p2.vId,
              seed: '1,2,3,4',
              p1TeamLabel: sampled.t1Label,
              p2TeamLabel: sampled.t2Label,
              game1Outcome: 'W',
              game2Outcome: 'L',
              category: 'WL',
              game1Turns: 10,
              game2Turns: 10,
              game1EndReason: 'win',
              game2EndReason: 'win',
              p1Game1PeakRam: 100,
              p1Game2PeakRam: 100,
              p2Game1PeakRam: 100,
              p2Game2PeakRam: 100,
              p1Game1BankSeconds: 100,
              p1Game2BankSeconds: 100,
              p2Game1BankSeconds: 100,
              p2Game2BankSeconds: 100,
              p1Game1MeanTurnMillis: 50,
              p1Game2MeanTurnMillis: 50,
              p2Game1MeanTurnMillis: 50,
              p2Game2MeanTurnMillis: 50,
              completedAt: ts,
            },
          });
        }

        // L1: hard |d_AB| <= 1 on every H2H pair and tight |own - opp| per version.
        const finalPairs = db.getPairAggregatesForLadder(vgc.id);
        const verSkew = new Map<number, number>();
        for (const p of finalPairs) {
          expect(Math.abs(p.lowKnown - p.highKnown)).toBeLessThanOrEqual(1);
          verSkew.set(
            p.lowVersionId,
            (verSkew.get(p.lowVersionId) ?? 0) + p.lowKnown - p.highKnown
          );
          verSkew.set(
            p.highVersionId,
            (verSkew.get(p.highVersionId) ?? 0) + p.highKnown - p.lowKnown
          );
        }
        for (const skew of verSkew.values()) {
          expect(Math.abs(skew)).toBeLessThanOrEqual(2);
        }

        // L2: zero catch-up spike for late joiner (expected ~8 in 20m at N=5) or post-unquarantine
        // (expected ~8 in 20m at N=5), and tight per-version & global exposure deficits.
        expect(lateJoinerFirst20Uses).toBeLessThanOrEqual(12);
        expect(postUnquarantineUses).toBeLessThanOrEqual(12);
        const finalExposure = db.getPoolRosterExposureForLadder(
          vgc.id,
          versions.map(v => v.vId)
        );
        for (const deficit of Object.values(finalExposure.byRoster)) {
          expect(Math.abs(deficit)).toBeLessThanOrEqual(3);
        }
        for (const byR of Object.values(finalExposure.byVersion)) {
          for (const deficit of Object.values(byR)) {
            expect(Math.abs(deficit)).toBeLessThanOrEqual(3);
          }
        }

        // L3: within every roster, all 10 teams stay within +-1 play of each other.
        for (const r of db.getActiveRosterForLadder(vgc.id)) {
          const uses = r.teams.map(t => t.uses);
          expect(Math.max(...uses) - Math.min(...uses)).toBeLessThanOrEqual(1);
        }
      } finally {
        db.close();
      }
    });
});

describe('mock scenarios & E2E lifecycle', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    teams.clearReferencePoolCache();
  });

  if (RUN_SLOW_TESTS) {
    test('exhibits short-run variance before converging to expected Elo over 900 matches',
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-conv-'));
        const db = new Database(':memory:', {now: 1_760_000_000});
        try {
          const runner = new mock.Runner({
            db,
            mockDir: tmpDir,
            now: 1_760_000_000,
            seed: 987654,
          });

          await runner.runScript(`
            reset --seed 987654
            ladder teams rby,adv
            register "AlphaAgent" --logo auto
            register "AnchorAgent" --logo auto
            register "GammaAgent" --logo auto
            submit alphaagent 1.0.0 rby=1700 adv=1320
            submit anchoragent 1.0.0 rby=1500 adv=1500
            submit gammaagent 1.0.0 rby=1300 adv=1680
            ladder anchor rby,adv anchoragent@1.0.0
            ladder open rby,adv
            play 15 --ladder rby --balanced --tie-rate 0
          `);

          const shortRby = new Map(
            db.getLeaderboardEntries('gen1ou20261109').map(e => [e.agentSlug, e.elo])
          );
          expect(shortRby.get('anchoragent')).toBeCloseTo(1500, 3);
          expect(Math.round(shortRby.get('alphaagent')!)).not.toBe(1700);

          await runner.runScript(`
            play 900 --ladder rby --balanced --tie-rate 0
            play 900 --ladder adv --balanced --tie-rate 0
          `);

          const longRby = new Map(
            db.getLeaderboardEntries('gen1ou20261109').map(e => [e.agentSlug, e.elo])
          );
          expect(longRby.get('alphaagent')!).toBeGreaterThan(1665);
          expect(longRby.get('alphaagent')!).toBeLessThan(1735);
          expect(longRby.get('gammaagent')!).toBeGreaterThan(1265);
          expect(longRby.get('gammaagent')!).toBeLessThan(1335);

          const longAdv = new Map(
            db.getLeaderboardEntries('gen3ou20261109').map(e => [e.agentSlug, e.elo])
          );
          expect(longAdv.get('alphaagent')!).toBeGreaterThan(1285);
          expect(longAdv.get('alphaagent')!).toBeLessThan(1355);
          expect(longAdv.get('gammaagent')!).toBeGreaterThan(1645);
          expect(longAdv.get('gammaagent')!).toBeLessThan(1715);
        } finally {
          db.close();
          fs.rmSync(tmpDir, {recursive: true, force: true});
        }
      },
      20_000);
  }

  test('persists mock state.json identically across sequential single-line runs',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-seq-'));
      const lines = [
        'reset --seed 4242 --now 2026-10-01T00:00:00Z',
        'ladder teams rby',
        'register "SoloOne" --pending',
        'qualify soloone',
        'register "SoloTwo"',
        'register "SoloThree"',
        'submit soloone 1.0.0 rby=1620',
        'submit solotwo 1.0.0 rby=1500',
        'submit solothree 1.0.0 rby=1420',
        'ladder anchor rby solotwo@1.0.0',
        'ladder open rby',
        'play 4 --ladder rby --over 2d',
        'simulate 3 --over 1d',
      ];

      const seqDb = new Database(':memory:');
      const batchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-batch-'));
      const batchDb = new Database(':memory:');
      try {
        for (const line of lines) {
          const runner = new mock.Runner({db: seqDb, mockDir: tmpDir});
          await runner.execLine(line);
        }

        const batchRunner = new mock.Runner({db: batchDb, mockDir: batchDir});
        await batchRunner.runScript(lines.join('\n'));

        const seqEntries = seqDb.getLeaderboardEntries('gen1ou20261109')
          .map(e => ({slug: e.agentSlug, elo: Math.round(e.elo * 100), m: e.matches}));
        const batchEntries = batchDb.getLeaderboardEntries('gen1ou20261109')
          .map(e => ({slug: e.agentSlug, elo: Math.round(e.elo * 100), m: e.matches}));
        expect(seqEntries).toEqual(batchEntries);
      } finally {
        seqDb.close();
        batchDb.close();
        fs.rmSync(batchDir, {recursive: true, force: true});
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

  test('simulates live battles turn-by-turn from turn 0 with 1s +/- 500ms per-side decisions',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-live-sim-'));
      const publicDir = path.join(tmpDir, 'public');
      fs.mkdirSync(publicDir, {recursive: true});
      const db = new Database(':memory:', {now: 1_760_000_000});
      const heartbeats: Array<arena.LiveMatch | {idle: true}> = [];
      const app = polka();
      const authInstance = new auth.Auth({
        config: E2E_AUTH,
        db,
        isAuthorizedGitHub: login => db.getDeveloperByGitHub(login) !== undefined,
      });
      authInstance.register(app);
      const arenaHandle = arena.register(app, {
        db,
        auth: authInstance,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir,
        onHeartbeat: info => {
          heartbeats.push(info.live ? structuredClone(info.live) : {idle: true});
        },
      });
      const srv = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
      const port = (srv.address() as {port: number}).port;
      const serverUrl = `http://127.0.0.1:${port}`;

      try {
        const mockDir = path.join(tmpDir, 'mock');
        const seedRunner = new mock.Runner({
          db,
          mockDir,
          publicDir,
        });
        await seedRunner.runScript([
          'reset --seed 7777 --now 2026-10-01T00:00:00Z',
          'ladder teams sv,rby',
          'register "AlphaAgent" --owner alphadev:alphadev.1001',
          'register "BetaAgent" --owner betadev:betadev.1002',
          'register "GammaAgent" --owner gammadev:gammadev.1003',
          'register "DeltaAgent" --owner deltadev:deltadev.1004',
          'submit alphaagent 1.0.0 sv=1620 rand=1600 vgc=1610',
          'submit betaagent 1.0.0 sv=1500 rand=1500 vgc=1500',
          'submit gammaagent 1.0.0 sv=1450 rand=1460 vgc=1480',
          'submit deltaagent 1.0.0 sv=1420 rand=1430 vgc=1440',
          'ladder anchor sv,rand,vgc betaagent@1.0.0',
          'ladder open sv,rand,vgc',
        ].join('\n'));

        const sleeps: number[] = [];
        const runner = new mock.Runner({
          db,
          mockDir,
          publicDir,
          serverUrl,
          arenaSecret: E2E_ARENA_SECRET,
          sleep: millis => {
            sleeps.push(millis);
            return Promise.resolve();
          },
        });

        // 1. Private team-preview ladder (`sv`): turn 0 init + preview -> turns 1..N for G1 & G2.
        heartbeats.length = 0;
        sleeps.length = 0;
        await runner.execLine('simulate --matches 1 --ladder sv');

        const svFrames = heartbeats.filter(
          (h): h is arena.LiveMatch => !('idle' in h)
        );
        expect(heartbeats[heartbeats.length - 1]).toEqual({idle: true});
        expect(svFrames.length).toBeGreaterThan(20);
        expect(sleeps).toHaveLength(svFrames.length);
        for (const ms of sleeps) {
          expect(ms).toBeGreaterThanOrEqual(500);
          expect(ms).toBeLessThanOrEqual(1500);
        }
        expect(new Set(sleeps).size).toBeGreaterThan(5);

        const svMatchId = svFrames[0].matchId;
        expect(svFrames.every(f => f.matchId === svMatchId)).toBe(true);
        expect(svFrames.every(f => f.viewer === undefined)).toBe(true);
        expect(svFrames.every(f => f.coarseTelemetry === true)).toBe(true);

        const svG1 = svFrames.filter(f => f.game === 1);
        const svG2 = svFrames.filter(f => f.game === 2);
        expect(svG1.slice(0, 4).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['init', 0, 'p1'],
          ['init', 0, 'p2'],
          ['preview', 0, 'p1'],
          ['preview', 0, 'p2'],
        ]);
        expect(svG1.slice(4, 8).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['battle', 1, 'p1'],
          ['battle', 1, 'p2'],
          ['battle', 2, 'p1'],
          ['battle', 2, 'p2'],
        ]);
        // Game 2 swaps Showdown seats: Match P2 (`activeSlot: 'p2'`) acts first on each turn.
        expect(svG2.slice(0, 4).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['init', 0, 'p2'],
          ['init', 0, 'p1'],
          ['preview', 0, 'p2'],
          ['preview', 0, 'p1'],
        ]);
        expect(svG2.slice(4, 8).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['battle', 1, 'p2'],
          ['battle', 1, 'p1'],
          ['battle', 2, 'p2'],
          ['battle', 2, 'p1'],
        ]);

        const svMatch = db.getRecentMatches(5).find(m => m.id === svMatchId);
        expect(svMatch).toBeDefined();
        const svG1MaxTurn = svG1[svG1.length - 1].turn;
        const svG2MaxTurn = svG2[svG2.length - 1].turn;
        expect(svG1MaxTurn).toBe(svMatch!.games[0].turns);
        expect(svG2MaxTurn).toBe(svMatch!.games[1].turns);
        expect(svG2[0].game1Summary?.turns).toBe(svG1MaxTurn);
        expect(svG1).toHaveLength(4 + svG1MaxTurn * 2);
        expect(svG2).toHaveLength(4 + svG2MaxTurn * 2);
        expect(svG1[0].p1.pokemon?.every(m => m.percent === 100)).toBe(true);
        expect(
          svG1[svG1.length - 1].p1.pokemon!.some(m => m.percent < 100) ||
          svG1[svG1.length - 1].p2.pokemon!.some(m => m.percent < 100)
        ).toBe(true);

        // 2. Public non-preview ladder (`rand`): turn 0 init -> turns 1..N with growing viewer log.
        heartbeats.length = 0;
        sleeps.length = 0;
        await runner.execLine('simulate --matches 1 --ladder rand');

        const randFrames = heartbeats.filter(
          (h): h is arena.LiveMatch => !('idle' in h)
        );
        const randG1 = randFrames.filter(f => f.game === 1);
        const randG2 = randFrames.filter(f => f.game === 2);
        expect(randG1.slice(0, 4).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['init', 0, 'p1'],
          ['init', 0, 'p2'],
          ['battle', 1, 'p1'],
          ['battle', 1, 'p2'],
        ]);
        expect(randG1[0].viewer).toBeUndefined();
        expect(randG1[2].viewer?.lines.includes('|turn|1')).toBe(true);
        let prevLen = 0;
        for (const frame of randG1.slice(2)) {
          const curLen = frame.viewer?.lines.length ?? 0;
          expect(curLen).toBeGreaterThanOrEqual(prevLen);
          prevLen = curLen;
        }
        const finalG1Lines = randG1[randG1.length - 1].viewer?.lines ?? [];
        expect(finalG1Lines.some(l => l.startsWith('|win|') || l === '|tie')).toBe(true);
        const g2StartLines = randG2[2].viewer?.lines ?? [];
        expect(g2StartLines).toContain(`|player|p1|${randG2[0].p2.name}|1`);
        expect(g2StartLines).toContain(`|player|p2|${randG2[0].p1.name}|2`);

        const randMatch = db.getRecentMatches(5).find(m => m.id === randFrames[0].matchId);
        expect(randMatch).toBeDefined();
        expect(randMatch!.games[0].turns).toBeGreaterThanOrEqual(18);
        expect(randMatch!.games[0].turns).toBeLessThanOrEqual(35);

        // 3. VGC pools ladder (`vgc`): realistic short doubles games (6..14 turns) & VGC timer.
        heartbeats.length = 0;
        sleeps.length = 0;
        await runner.execLine('simulate --matches 1 --ladder vgc');

        const vgcFrames = heartbeats.filter(
          (h): h is arena.LiveMatch => !('idle' in h)
        );
        const vgcG1 = vgcFrames.filter(f => f.game === 1);
        expect(vgcG1.slice(0, 4).map(f => [f.phase, f.turn, f.activeSlot])).toEqual([
          ['init', 0, 'p1'],
          ['init', 0, 'p2'],
          ['preview', 0, 'p1'],
          ['preview', 0, 'p2'],
        ]);
        // VGC `timeoutAutoChoose` preview does not deduct from the 420s Your Time bank.
        expect(vgcG1[4].p1.bankSeconds).toBe(420);
        expect(vgcG1[4].p2.bankSeconds).toBe(420);
        const vgcMatch = db.getRecentMatches(5).find(m => m.id === vgcFrames[0].matchId);
        expect(vgcMatch).toBeDefined();
        expect(vgcMatch!.games[0].turns).toBeGreaterThanOrEqual(6);
        expect(vgcMatch!.games[0].turns).toBeLessThanOrEqual(14);
        expect(vgcMatch!.games[1].turns).toBeGreaterThanOrEqual(6);
        expect(vgcMatch!.games[1].turns).toBeLessThanOrEqual(14);
      } finally {
        arenaHandle.close();
        await new Promise<void>(resolve => srv.close(() => resolve()));
        db.close();
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

  test('executes tools/scenarios/e2e.mock against Polka HTTP',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-'));
      const mockDir = path.join(tmpDir, 'mock');
      const staticDir = path.join(mockDir, 'static');
      const avatarsDir = path.join(staticDir, 'avatars');
      const publicDir = path.join(tmpDir, 'public');
      const poolDir = path.join(tmpDir, 'pool');
      fs.mkdirSync(poolDir, {recursive: true});
      fs.mkdirSync(publicDir, {recursive: true});

      let nowSeconds = 1_760_000_000;
      const db = new Database(':memory:', {now: nowSeconds});

      const discordCalls: Array<{method: string; url: string; body?: string}> = [];
      globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
        if (url.startsWith('https://discord.com/api/v10')) {
          const method = init?.method ?? 'GET';
          const body = typeof init?.body === 'string' ? init.body : undefined;
          discordCalls.push({method, url, ...(body ? {body} : {})});
          if (method === 'POST' && url.endsWith('/users/@me/channels')) {
            const parsed = JSON.parse(body ?? '{}') as {recipient_id?: string};
            return Promise.resolve(new Response(
              JSON.stringify({id: `dm-${parsed.recipient_id ?? 'unknown'}`}),
              {status: 200, headers: {'content-type': 'application/json'}}
            ));
          }
          if (method === 'POST' && url.endsWith('/messages')) {
            return Promise.resolve(new Response(
              JSON.stringify({id: `msg-${discordCalls.length}`}),
              {status: 200, headers: {'content-type': 'application/json'}}
            ));
          }
          return Promise.resolve(new Response(undefined, {status: 204}));
        }
        return realFetch(input, init);
      };

      const app = polka();
      const authInstance = new auth.Auth({
        config: E2E_AUTH,
        db,
        isAuthorizedGitHub: login => db.getDeveloperByGitHub(login) !== undefined,
      });
      authInstance.register(app);

      const discordState = new Map<string, string | undefined>();
      const poolsByLadder = new Map<string, string[]>([
        ['gen9championsvgc2026regmc', [poolDir]],
        ['gen9championsvgc2027regma', [poolDir]],
      ]);

      account.register(app, {
        db,
        auth: authInstance,
        poolsByLadder,
        rateLimitMaxAttempts: 50,
        now: () => nowSeconds,
      });

      let statusQueue: Promise<unknown> = Promise.resolve();
      const arenaHandle = arena.register(app, {
        db,
        auth: authInstance,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir,
        now: () => nowSeconds,
        onSubmissionStatus: result => {
          statusQueue = statusQueue.then(async () => {
            await discord.notifySubmissionStatus(
              db, 'e2e-discord-token', DISCORD_CONFIG, result, discordState
            );
          });
          return statusQueue.then(() => undefined);
        },
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir,
        staticDir,
        avatarsDir,
        now: () => nowSeconds,
      });

      const server = http.createServer((req, res) => app.handler(req as polka.Request, res));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const cookieFor = (githubLogin: string, githubId = 1001) => {
        const exp = Math.max(nowSeconds, Math.floor(Date.now() / 1000)) + 86400;
        const tok = auth.signToken(
          {github: {id: githubId, login: githubLogin}, exp},
          E2E_AUTH.sessionSecret
        );
        return `${auth.SESSION_COOKIE}=${encodeURIComponent(tok)}`;
      };

      const seenCheckpoints: string[] = [];
      const guildMembers: discord.GuildMember[] = [
        {user: {id: '513513270670262284', username: 'scheibo'}, roles: []},
        {user: {id: '283674461268344832', username: 'pmariglia'}, roles: []},
        {user: {id: '300000000000000001', username: 'jakegrigsby'}, roles: []},
        {user: {id: '300000000000000002', username: 'batistas_dick'}, roles: []},
        {user: {id: '300000000000000005', username: 'asterdev'}, roles: []},
      ];

      try {
        const checkpointHandlers: Record<
          string,
          (r: mock.Runner) => Promise<void> | void
        > = {
          'pre-launch': async () => {
            const preRes = await realFetch(`${baseUrl}/account/`, {
              headers: {cookie: cookieFor('scheibo')},
            });
            expect(preRes.status).toBe(200);
            const preHtml = await preRes.text();
            expect(preHtml).toContain('Eligible');
            expect(preHtml).toContain('(upcoming)');
            expect(preHtml).not.toContain('<fieldset class="form-fieldset" disabled>');

            const pendingRes = await realFetch(`${baseUrl}/account/`, {
              headers: {cookie: cookieFor('asterdev', 1005)},
            });
            const pendingHtml = await pendingRes.text();
            expect(pendingHtml).toContain('Pending');
            expect(pendingHtml).toContain('<fieldset class="form-fieldset" disabled>');

            expect(() => db.setLadderStatus('gen1ou20261109', 'active')).toThrow(/harvested teams/);
          },
          'teams-uploaded': async () => {
            const client = new arena.Client({
              serverUrl: baseUrl,
              arenaSecret: E2E_ARENA_SECRET,
            });
            const fetched = await client.getLadderTeams('gen1ou20261109');
            expect(fetched.ladderId).toBe('gen1ou20261109');
            expect(fetched.count).toBe(4);
            expect(fetched.teams).toHaveLength(4);

            const etagRes = await realFetch(`${baseUrl}/api/arena/ladders/gen1ou20261109/teams`, {
              headers: {
                authorization: `Bearer ${E2E_ARENA_SECRET}`,
                'if-none-match': `"${fetched.sha256}"`,
              },
            });
            expect(etagRes.status).toBe(304);

            expect(() => db.setLadderStatus('gen1ou20261109', 'active')).toThrow(
              /requires at least 2 distinct active entries/
            );
          },
          'after-smoke-fail': async () => {
            await statusQueue;
            const failedRow = db.getVersionBySlugAndLabel('0-error', '0.1.0-bad')!;
            expect(failedRow.smokeStatus).toBe('failed');
            expect(failedRow.notified).toBe(true);
            expect(
              discordCalls.some(c => c.url.includes('/channels/dm-513513270670262284/messages'))
            ).toBe(true);
            const afterFailHtml = await (await realFetch(`${baseUrl}/account/`, {
              headers: {cookie: cookieFor('scheibo')},
            })).text();
            expect(afterFailHtml).not.toContain('(DM sent)');
            expect(afterFailHtml).toContain('Eligible');
          },
          'pending-auth-token': async () => {
            const pendingCheck = await realFetch(`${baseUrl}/api/arena/pending-submissions`, {
              headers: {authorization: `Bearer ${E2E_ARENA_SECRET}`},
            });
            const pendingData = await pendingCheck.json() as {
              submissions: Array<{agentSlug: string; authToken?: string}>;
            };
            expect(pendingData.submissions.find(s => s.agentSlug === '0-error')?.authToken)
              .toBe('Bearer private-r2-token');
          },
          'pre-anchor-rby': () => {
            expect(() => db.setLadderStatus('gen1ou20261109', 'active')).toThrow(
              /no active 1500-Elo anchor/
            );
          },
          'two-vgc-agents': async r => {
            expect(db.getVersionBySlugAndLabel('0-error', '1.0.0')?.authTokenEncoding)
              .toBeUndefined();
            // With only 2 agents on VGC (min = 4), VGC refuses activation and scheduling
            expect(() => db.setLadderStatus('gen9championsvgc2026regmc', 'active')).toThrow(
              /requires at least 4 distinct active entries/
            );
            expect(await r.playNextScheduledMatch({
              ladders: [db.getLadder('gen9championsvgc2026regmc')!],
            })).toBeUndefined();
            const rbyStep = await r.playNextScheduledMatch({
              ladders: [db.getLadder('gen1ou20261109')!],
            });
            expect(rbyStep?.ladderId).toBe('gen1ou20261109');
          },
          'three-vgc-agents': async r => {
            // With 3 agents on VGC (min = 4), VGC still refuses activation and scheduling
            expect(() => db.setLadderStatus('gen9championsvgc2026regmc', 'active')).toThrow(
              /requires at least 4 distinct active entries/
            );
            expect(await r.playNextScheduledMatch({
              ladders: [db.getLadder('gen9championsvgc2026regmc')!],
            })).toBeUndefined();
          },
          'four-vgc-agents': () => {
            const recentVgc = db.getRecentMatches(5)
              .find(m => m.ladderId === 'gen9championsvgc2026regmc');
            expect(recentVgc).toBeDefined();
            expect(recentVgc?.p1.teamLabel).toMatch(/^(?:P[12]:)?[0-9a-f]{12}$/);
            expect(recentVgc?.p2.teamLabel).toMatch(/^(?:P[12]:)?[0-9a-f]{12}$/);
          },
          'third-version-retired': () => {
            const rbyEntries = db.getLeaderboardEntries('gen1ou20261109')
              .filter(e => e.agentSlug === '0-error');
            expect(rbyEntries.filter(e => e.role !== 'retired')).toHaveLength(2);
            expect(rbyEntries.filter(e => e.role === 'retired')).toHaveLength(1);
          },
          'discord-synced': () => {
            expect(guildMembers.find(m => m.user.username === 'scheibo')?.roles)
              .toContain('1568629775122309210');
            expect(guildMembers.find(m => m.user.username === 'asterdev')?.roles)
              .not.toContain('1568629775122309210');
            const rbyLeader = db.getArenaLadderRoleTargets().find(t => t.slot === 'rby')!;
            expect(rbyLeader.discordIds.length).toBeGreaterThan(0);
            for (const holderId of rbyLeader.discordIds) {
              expect(guildMembers.find(m => m.user.id === holderId)?.roles)
                .toContain('1563716887131459685');
            }
          },
          'vgc-rotated': async () => {
            expect(db.getLadder('gen9championsvgc2026regmc')?.status).toBe('settling');
            expect(db.getLadder('gen9championsvgc2027regma')?.status).toBe('upcoming');
            expect(db.getLadder('gen9championsvgc2027regma')?.discord)
              .toBe('1564121375558340768');
            const settlingBattlesRes = await realFetch(
              `${baseUrl}/api/battles.json?ladder=gen9championsvgc2026regmc&limit=5`
            );
            const settlingBattles = await settlingBattlesRes.json() as {
              matches: Array<{id: string; games: Array<{logHref?: string}>}>;
            };
            expect(settlingBattles.matches.length).toBeGreaterThan(0);
            const firstSettling = settlingBattles.matches[0];
            expect(firstSettling.games[0].logHref).toBe(
              `/arena/ladders/gen9championsvgc2026regmc/${firstSettling.id}a.log.json`
            );
            const settlingTeamsRes = await realFetch(
              `${baseUrl}/arena/ladders/gen9championsvgc2026regmc/teams.json`
            );
            expect(settlingTeamsRes.status).toBe(200);
          },
          'vgc-archived': async () => {
            expect(db.getLadder('gen9championsvgc2026regmc')?.status).toBe('archived');
            const oldVgcDir = path.join(publicDir, 'arena', 'ladders', 'gen9championsvgc2026regmc');
            expect(fs.existsSync(path.join(oldVgcDir, 'gen9championsvgc2026regmc-logs.tar.zst')))
              .toBe(true);
            const archivedBattlesRes = await realFetch(
              `${baseUrl}/api/battles.json?ladder=gen9championsvgc2026regmc&limit=5`
            );
            const archivedBattles = await archivedBattlesRes.json() as {
              matches: Array<{id: string; games: Array<{logHref?: string}>}>;
            };
            expect(archivedBattles.matches.length).toBeGreaterThan(0);
            const firstArchived = archivedBattles.matches[0];
            expect(firstArchived.games[0].logHref).toBe(
              `/arena/ladders/gen9championsvgc2026regmc/${firstArchived.id}a.log.json`
            );
            expect(firstArchived.games[1].logHref).toBe(
              `/arena/ladders/gen9championsvgc2026regmc/${firstArchived.id}b.log.json`
            );
            const replayBothRes = await realFetch(
              `${baseUrl}${firstArchived.games[0].logHref}?side=both`
            );
            expect(replayBothRes.status).toBe(200);
            const replayBoth = await replayBothRes.json() as {lines: string[]};
            expect(replayBoth.lines.some(l => l.startsWith('|player|p1|'))).toBe(true);
            const oldTeamsRes = await realFetch(
              `${baseUrl}/arena/ladders/gen9championsvgc2026regmc/teams.json`
            );
            expect(oldTeamsRes.status).toBe(200);
            const newTeamsRes = await realFetch(
              `${baseUrl}/arena/ladders/gen9championsvgc2027regma/teams.json`
            );
            expect(newTeamsRes.status).toBe(404);
          },
          quarantined: async () => {
            await statusQueue;
            const mtVer = db.getVersionBySlugAndLabel('mewstruck', '1.0.0')!;
            expect(mtVer.smokeStatus).toBe('quarantined');
            expect(mtVer.notified).toBe(true);
            expect(
              discordCalls.some(c => c.url.includes('/channels/dm-300000000000000002/messages'))
            ).toBe(true);
            expect(
              discordCalls.some(c => c.url.includes('/channels/dm-513513270670262284/messages'))
            ).toBe(true);
          },
        };

        const runner = new mock.Runner({
          db,
          mockDir,
          publicDir,
          now: nowSeconds,
          serverUrl: baseUrl,
          arenaSecret: E2E_ARENA_SECRET,
          sessionSecret: E2E_AUTH.sessionSecret,
          onTimeChange: nextNow => {
            nowSeconds = nextNow;
          },
          onDiscordSync: async () => {
            discordCalls.length = 0;
            const origLog = console.log;
            console.log = () => undefined;
            try {
              await discord.syncArenaRoles(
                db, 'e2e-discord-token', DISCORD_CONFIG, discordState, guildMembers
              );
            } finally {
              console.log = origLog;
            }
          },
          onCheckpoint: async (name, r) => {
            seenCheckpoints.push(name);
            const handler = checkpointHandlers[name];
            await handler(r);
          },
        });

        await runner.runFile(root('tools', 'scenarios', 'e2e.mock'));

        expect(seenCheckpoints).toEqual([
          'pre-launch',
          'teams-uploaded',
          'after-smoke-fail',
          'pending-auth-token',
          'pre-anchor-rby',
          'two-vgc-agents',
          'three-vgc-agents',
          'four-vgc-agents',
          'third-version-retired',
          'discord-synced',
          'vgc-rotated',
          'vgc-archived',
          'quarantined',
        ]);
      } finally {
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    },
    30_000);

  test('streams live battle and tournament SSE updates in Playwright', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-sse-'));
    const viewPublicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(viewPublicDir, {recursive: true});
    const nowSeconds = 1_760_000_000;
    const sseDb = new Database(':memory:', {now: nowSeconds});

    try {
      sseDb.syncLadders(undefined, nowSeconds);
      sseDb.syncProjectsFromYaml(
        [
          '- name: 0 ERROR',
          '  active: 2026',
          '  arena: {owners: {scheibo: pre.10544}}',
          '- name: Foul Play',
          '  active: 2026',
          '  arena: {owners: {pmariglia: pmariglia.535629}}',
          '- name: Metamon',
          '  active: 2026',
          '  arena: {owners: {metadev: metadev.30001}}',
          '- name: Jaxcalibur',
          '  active: 2026',
          '  arena: {owners: {jaxdev: jaxdev.40001}}',
        ].join('\n'),
        path.join(tmpDir, 'avatars'),
        nowSeconds
      );
      sseDb.db.prepare(
        "UPDATE ladders SET status = 'active' " +
          "WHERE id IN ('gen1ou20261109', 'gen9championsvgc2026regmc')"
      ).run();

      const slugs = ['0-error', 'foul-play', 'metamon', 'jaxcalibur'];
      const vgcLadder = sseDb.getCurrentLadders().find(l => l.slot === 'vgc')!;
      const randLadder = sseDb.getCurrentLadders().find(l => l.slot === 'rand')!;
      const versions: number[] = [];
      for (let i = 0; i < slugs.length; i++) {
        const agent = sseDb.getAgentBySlug(slugs[i])!;
        sseDb.setAgentLadders(slugs[i], ['rby', 'vgc', 'rand'], nowSeconds);
        const sub = sseDb.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: `https://github.com/pkmn/${slugs[i]}.tar.zst`,
          sha256: String(i + 1).repeat(64),
          ladderIds: ['gen1ou20261109', vgcLadder.id, randLadder.id],
          now: nowSeconds,
        });
        sseDb.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: nowSeconds + 1,
        });
        versions.push(sub.id);
      }

      sseDb.upsertTournament({
        id: '2',
        name: 'Tournament #2: Live SV OU',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'GCP L4 Spot',
        status: 'running',
        startsAt: nowSeconds - 1800,
      });
      for (let i = 0; i < slugs.length; i++) {
        const agent = sseDb.getAgentBySlug(slugs[i])!;
        sseDb.upsertTournamentEntrant({
          tournamentId: '2',
          agentId: agent.id,
          versionId: versions[i],
          seed: i + 1,
          elo: 1600 - i * 40,
          se: 30,
          points: 0,
          gameWins: 0,
          gameLosses: 0,
          gameTies: 0,
        });
      }

      viewer.renderPage(viewPublicDir);
      const viewApp = polka();
      new auth.Auth({db: sseDb, config: E2E_AUTH}).register(viewApp);
      viewApp.use(createStaticHtmlMiddleware(render.PUBLIC_DIR));
      const viewArena = arena.register(viewApp, {
        db: sseDb,
        arenaSecret: E2E_ARENA_SECRET,
        sessionSecret: E2E_AUTH.sessionSecret,
        publicDir: viewPublicDir,
        now: () => nowSeconds,
      });
      render.register(viewApp, {
        db: sseDb,
        arena: viewArena,
        publicDir: viewPublicDir,
        now: () => nowSeconds,
      });

      const mimeByExt: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.log': 'text/plain; charset=utf-8',
      };
      const battleSseResponses = new Set<http.ServerResponse>();
      const viewServer = http.createServer((req, res) => {
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
        const pathname = decodeURIComponent(parsedUrl.pathname);
        if (pathname === '/api/battles/stream' && !parsedUrl.search) {
          battleSseResponses.add(res);
          res.on('close', () => battleSseResponses.delete(res));
        }
        const isStaticAsset = pathname.startsWith('/arena/viewer/') ||
          (pathname.endsWith('.log.json') && !parsedUrl.search) ||
          (/\.[a-z0-9]{1,8}$/i.test(pathname) && !/\.html?$/i.test(pathname) &&
            !pathname.startsWith('/api/') && !pathname.startsWith('/projects/') &&
            !pathname.startsWith('/arena/'));
        if (isStaticAsset) {
          for (const rootDir of [viewPublicDir, render.PUBLIC_DIR]) {
            const candidate = path.resolve(rootDir, `.${pathname}`);
            if (candidate.startsWith(rootDir) && fs.existsSync(candidate)) {
              const st = fs.statSync(candidate);
              const file = st.isDirectory() ? path.join(candidate, 'index.html') : candidate;
              if (fs.existsSync(file) && fs.statSync(file).isFile()) {
                const ext = path.extname(file).toLowerCase();
                res.statusCode = 200;
                res.setHeader('Content-Type', mimeByExt[ext] ?? 'application/octet-stream');
                res.end(fs.readFileSync(file));
                return;
              }
            }
          }
        }
        void viewApp.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => viewServer.listen(0, '127.0.0.1', resolve));
      const viewBaseUrl = `http://127.0.0.1:${(viewServer.address() as {port: number}).port}`;

      const browser = await chromium.launch({args: ['--disable-gpu']});
      try {
        // Real live EventSource SSE interaction test (no SSE stubbing — direct 127.0.0.1!)
        const liveClient = new arena.Client({
          serverUrl: viewBaseUrl,
          arenaSecret: E2E_ARENA_SECRET,
        });
        const liveCtx = await browser.newContext({
          viewport: {width: 375, height: 667},
          colorScheme: 'dark',
        });
        await liveCtx.route('**/*', async route => {
          const u = new URL(route.request().url());
          if (u.origin !== viewBaseUrl) {
            await route.fulfill({status: 204, body: ''});
            return;
          }
          await route.continue();
        });
        const livePage = await liveCtx.newPage();
        await livePage.clock.install();
        const liveErrors: string[] = [];
        livePage.on('pageerror', err => liveErrors.push(err.message));
        livePage.on('console', msg => {
          if (msg.type() === 'error') liveErrors.push(msg.text());
        });

        // Part A: `/arena/battles/` live SSE updates without refreshing
        await livePage.goto(`${viewBaseUrl}/arena/battles/`, {waitUntil: 'domcontentloaded'});

        // Verify top-right controls & manual theme switcher (`system -> light -> dark -> system`)
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
          hasControls: Boolean(
            document.getElementById('theme-toggle') && document.getElementById('account-link')
          ),
        }))).toEqual({theme: 'dark', mode: 'system', saved: null, hasControls: true});

        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'light', mode: 'light', saved: 'light'});

        await livePage.reload({waitUntil: 'domcontentloaded'});
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'light', mode: 'light', saved: 'light'});

        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'dark', mode: 'dark', saved: 'dark'});

        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'dark', mode: 'system', saved: null});

        // Under light OS, clicking starts opposite (`system -> dark -> light -> system`)
        await livePage.emulateMedia({colorScheme: 'light'});
        await livePage.waitForFunction(
          () => document.documentElement.getAttribute('data-theme') === 'light'
        );
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
        }))).toEqual({theme: 'light', mode: 'system'});
        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'dark', mode: 'dark', saved: 'dark'});
        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'light', mode: 'light', saved: 'light'});
        await livePage.locator('#theme-toggle').click();
        expect(await livePage.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          mode: document.documentElement.getAttribute('data-theme-mode'),
          saved: localStorage.getItem('theme'),
        }))).toEqual({theme: 'light', mode: 'system', saved: null});
        await livePage.emulateMedia({colorScheme: 'dark'});

        await livePage.locator('label[for="bf-vgc"]').click();
        await livePage.waitForFunction(
          () => (document.getElementById('bf-vgc') as HTMLInputElement | undefined)?.checked
        );

        const vgcEntries = sseDb.getLeaderboardEntries(vgcLadder.id)
          .filter(e => e.role !== 'retired');
        const p1Entry = vgcEntries[0];
        const p2Entry = vgcEntries[1];

        await liveClient.sendHeartbeat({
          heartbeatSeq: 500,
          matchId: 'vgc-sse-live-001',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 1,
          turn: 4,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds - 2,
          turnBudgetSeconds: 150,
          incrementSeconds: 25,
          p1: {
            slug: p1Entry.agentSlug,
            name: p1Entry.agentName,
            version: p1Entry.version,
            bankSeconds: 148,
            lastTurnMillis: 310,
            meanTurnMillis: 300,
            ram: 1024,
            team: 'P1:aabbccddeeff',
            pokemon: [
              {percent: 84, color: 'green'},
              {percent: 50, color: 'yellow'},
              {percent: 16, color: 'red'},
              {percent: 0, color: 'fainted'},
            ],
          },
          p2: {
            slug: p2Entry.agentSlug,
            name: p2Entry.agentName,
            version: p2Entry.version,
            bankSeconds: 150,
            lastTurnMillis: 420,
            meanTurnMillis: 400,
            ram: 1280,
            team: '112233445566',
            pokemon: [
              {percent: 100, color: 'green'},
              {percent: 73, color: 'green'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
          },
        });
        await livePage.waitForFunction(
          () => document.getElementById('live-panel')?.textContent
            ?.includes('vgc-sse-live-001')
        );
        expect(await livePage.locator('#state-p1').textContent()).toContain('RUNNING');
        expect(await livePage.locator('#slot-p2.paused').count()).toBe(1);

        // Opt-in HP % toggle (via clicking HP orbs) defaults off, persists to localStorage, and
        // survives SSE + reload (no literal checkbox).
        expect(await livePage.locator('#live-hp-pct').count()).toBe(0);
        const readHpPctUi = () => livePage.evaluate(() => ({
          expanded: document.documentElement.classList.contains('show-hp-pct'),
          saved: localStorage.getItem('pkmn-live-hp-percent'),
          pctVisible: getComputedStyle(document.querySelector('#live-panel .hp-pct')!).display !==
            'none',
        }));
        expect(await readHpPctUi()).toEqual({
          expanded: false,
          saved: null,
          pctVisible: false,
        });

        const firstOrbs = livePage.locator('#live-panel .hp-orbs').first();
        expect(await firstOrbs.getAttribute('role')).toBe('button');
        expect(await firstOrbs.getAttribute('tabindex')).toBe('0');
        expect(await firstOrbs.getAttribute('aria-pressed')).toBe('false');
        await firstOrbs.focus();
        await livePage.keyboard.press('Enter');
        expect(await readHpPctUi()).toEqual({
          expanded: true,
          saved: '1',
          pctVisible: true,
        });
        expect(await firstOrbs.getAttribute('aria-pressed')).toBe('true');
        await livePage.keyboard.press('Space');
        expect(await readHpPctUi()).toEqual({
          expanded: false,
          saved: null,
          pctVisible: false,
        });
        await firstOrbs.click();
        expect(await readHpPctUi()).toEqual({
          expanded: true,
          saved: '1',
          pctVisible: true,
        });

        // Swap active slot & advance to Game 2 via SSE without refreshing
        await liveClient.sendHeartbeat({
          heartbeatSeq: 501,
          matchId: 'vgc-sse-live-001',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 2,
          turn: 9,
          activeSlot: 'p2',
          turnStartedAt: nowSeconds - 1,
          turnBudgetSeconds: 145,
          incrementSeconds: 25,
          game1Summary: {winnerSlot: 'p1', turns: 11},
          p1: {
            slug: p1Entry.agentSlug,
            name: p1Entry.agentName,
            version: p1Entry.version,
            bankSeconds: 140,
            lastTurnMillis: 315,
            meanTurnMillis: 305,
            ram: 1040,
            team: 'P1:aabbccddeeff',
            pokemon: [
              {percent: 91, color: 'green'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
          },
          p2: {
            slug: p2Entry.agentSlug,
            name: p2Entry.agentName,
            version: p2Entry.version,
            bankSeconds: 145,
            lastTurnMillis: 410,
            meanTurnMillis: 405,
            ram: 1290,
            team: '112233445566',
            pokemon: [
              {percent: 100, color: 'green'},
              {percent: 42, color: 'yellow'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
          },
        });
        await livePage.waitForFunction(
          () => document.getElementById('live-panel')?.textContent?.includes('Game 2 / 2')
        );
        expect(await livePage.locator('#state-p1').textContent()).toContain('RUNNING');
        expect(await livePage.locator('#slot-p2.paused').count()).toBe(1);
        expect(await readHpPctUi()).toEqual({
          expanded: true,
          saved: '1',
          pctVisible: true,
        });

        // Persists across full reload and toggles back off by clicking the orbs directly
        const streamRequest = livePage.waitForRequest(
          r => r.url().includes('/api/battles/stream')
        );
        await livePage.reload({waitUntil: 'domcontentloaded'});
        await streamRequest;
        for (let i = 0; i < 100 && viewArena.getState().sseViewers.battles === 0; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(viewArena.getState().sseViewers.battles).toBeGreaterThan(0);
        expect(await readHpPctUi()).toEqual({
          expanded: true,
          saved: '1',
          pctVisible: true,
        });

        await livePage.locator('#live-panel .hp-orbs').first().click();
        expect(await readHpPctUi()).toEqual({
          expanded: false,
          saved: null,
          pctVisible: false,
        });
        // Format filter (`?slot=vgc`) persists across reload without an extra history fetch.
        expect(await livePage.evaluate(() => ({
          search: location.search,
          vgcChecked: Boolean(
            (document.getElementById('bf-vgc') as HTMLInputElement | null)?.checked
          ),
        }))).toEqual({search: '?slot=vgc', vgcChecked: true});

        // Complete VGC match & start next RBY match -> VGC row prepends to filtered history
        // AND #live-panel transitions to the new RBY match without refreshing!
        await liveClient.completeMatch({
          match: {
            id: 'vgc-sse-live-001',
            ladderId: vgcLadder.id,
            p1VersionId: p1Entry.versionId,
            p2VersionId: p2Entry.versionId,
            seed: '42,43,44,45',
            p1TeamLabel: 'P1:aabbccddeeff',
            p2TeamLabel: '112233445566',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 11,
            game2Turns: 13,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 1050,
            p1Game2PeakRam: 1050,
            p2Game1PeakRam: 1300,
            p2Game2PeakRam: 1300,
            p1Game1BankSeconds: 142,
            p1Game2BankSeconds: 136,
            p2Game1BankSeconds: 130,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 305,
            p1Game2MeanTurnMillis: 305,
            p2Game1MeanTurnMillis: 405,
            p2Game2MeanTurnMillis: 405,
            p1Game1Pokemon: [
              {percent: 84, color: 'green'},
              {percent: 27, color: 'yellow'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
            p2Game1Pokemon: [
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
            p1Game2Pokemon: [
              {percent: 61, color: 'green'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
            p2Game2Pokemon: [
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
            completedAt: nowSeconds,
          },
        });
        await liveClient.sendHeartbeat({
          heartbeatSeq: 502,
          matchId: 'rby-sse-next-002',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: 2,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: {
            slug: p1Entry.agentSlug,
            name: p1Entry.agentName,
            version: p1Entry.version,
            bankSeconds: 150,
            lastTurnMillis: 200,
            meanTurnMillis: 200,
            ram: 700,
          },
          p2: {
            slug: p2Entry.agentSlug,
            name: p2Entry.agentName,
            version: p2Entry.version,
            bankSeconds: 150,
            lastTurnMillis: 220,
            meanTurnMillis: 220,
            ram: 750,
          },
        });

        await livePage.waitForSelector('#battles-tbody tr#vgc-sse-live-001');
        await livePage.waitForFunction(
          () => document.getElementById('live-panel')?.textContent
            ?.includes('rby-sse-next-002')
        );
        await livePage.locator('#battles-tbody tr#vgc-sse-live-001 td').first().click();
        const sseVgcDetail = await livePage.locator(
          '#battles-tbody tr[data-detail-for="vgc-sse-live-001"]:not(.hide)'
        ).textContent();
        expect(sseVgcDetail).not.toContain('Seed:');
        expect(sseVgcDetail).not.toContain('42,43,44,45');
        expect(sseVgcDetail).toContain('Team: P1 Known');
        expect(sseVgcDetail).toContain('Team: P2 Known');
        expect(sseVgcDetail).not.toContain('aabbccddeeff');
        expect(sseVgcDetail).not.toContain('112233445566');

        // Post-match expanded history row renders HP orbs and toggles HP % on orb click
        const readDetailHpPct = () => livePage.evaluate(() => {
          const detail = document.querySelector(
            '#battles-tbody tr[data-detail-for="vgc-sse-live-001"] .battle-detail'
          );
          const pct = detail?.querySelector('.hp-pct');
          return {
            orbCount: detail?.querySelectorAll('.hp-orb').length ?? 0,
            pctText: pct?.textContent ?? '',
            pctVisible: pct ? getComputedStyle(pct).display !== 'none' : false,
          };
        });
        expect(await readDetailHpPct()).toEqual({
          orbCount: 16,
          pctText: '84%',
          pctVisible: false,
        });
        await livePage
          .locator('#battles-tbody tr[data-detail-for="vgc-sse-live-001"] .hp-orbs')
          .first()
          .click();
        expect(await readDetailHpPct()).toEqual({
          orbCount: 16,
          pctText: '84%',
          pctVisible: true,
        });
        // Clicking orbs inside the expanded history row toggles HP % back off
        await livePage
          .locator('#battles-tbody tr[data-detail-for="vgc-sse-live-001"] .hp-orbs')
          .first()
          .click();
        expect(await readDetailHpPct()).toEqual({
          orbCount: 16,
          pctText: '84%',
          pctVisible: false,
        });

        // Part A2: Live RAND viewer focus-lock, 1-line live ticker, spoiler deferral & return
        await livePage.locator('label[for="bf-all"]').click();
        await livePage.waitForFunction(
          () => (document.getElementById('bf-all') as HTMLInputElement | undefined)?.checked
        );
        const randEntries = sseDb.getLeaderboardEntries(randLadder.id)
          .filter(e => e.role !== 'retired');
        const rP1 = randEntries[0];
        const rP2 = randEntries[1];
        const makeRandSlot = (entry: typeof rP1) => ({
          slug: entry.agentSlug,
          name: entry.agentName,
          version: entry.version,
          bankSeconds: 145,
          lastTurnMillis: 120,
          meanTurnMillis: 115,
          ram: 640,
        });
        const randWatchingLines = [
          `|player|p1|${rP1.agentName}|1`,
          `|player|p2|${rP2.agentName}|2`,
          '|gametype|singles',
          '|gen|9',
          '|tier|[Gen 9] Random Battle',
          '|start',
          '|switch|p1a: Pikachu|Pikachu, L80|210/210',
          '|switch|p2a: Charizard|Charizard, L80|250/250',
          '|turn|1',
          '|move|p1a: Pikachu|Thunderbolt|p2a: Charizard',
          '|-damage|p2a: Charizard|90/250',
        ];
        await liveClient.sendHeartbeat({
          heartbeatSeq: 600,
          matchId: 'rand-sse-001',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: randWatchingLines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('battle-viewer-wrap')?.classList.contains('hide') &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('rand-sse-001'))
        );
        const randFrameHandle = await livePage.locator('#ps-viewer-frame').elementHandle();
        const randFrame = await randFrameHandle.contentFrame();
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Thunderbolt'))
        );

        // Arena moves to Game 2 while viewer is still watching Game 1 -> focus-lock + ticker
        const randG2Lines = [
          `|player|p1|${rP2.agentName}|1`,
          `|player|p2|${rP1.agentName}|2`,
          '|gametype|singles',
          '|gen|9',
          '|tier|[Gen 9] Random Battle',
          '|start',
          '|switch|p1a: Zapdos|Zapdos, L80|270/270',
          '|switch|p2a: Ting-Lu|Ting-Lu, L80|380/380',
          '|turn|1',
          '|move|p1a: Zapdos|Hurricane|p2a: Ting-Lu',
          '|-damage|p2a: Ting-Lu|290/380',
        ];
        await liveClient.sendHeartbeat({
          heartbeatSeq: 601,
          matchId: 'rand-sse-001',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 2,
          turn: 1,
          activeSlot: 'p2',
          turnStartedAt: nowSeconds,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          game1Summary: {winnerSlot: 'p1', turns: 22},
          viewer: {lines: randG2Lines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForSelector('#live-panel-wrap.replay-locked #live-return-btn');
        expect(await livePage.locator('.live-ticker').textContent()).toContain('Game 2 / 2');
        expect(await livePage.locator('#live-return-btn').textContent())
          .toContain('Jump to live (Game 2)');
        const g1ReplayHead = await livePage.locator('.live-replay-head').textContent();
        expect(g1ReplayHead).toContain('Replay');
        expect(g1ReplayHead).toContain('rand-sse-001');
        expect(g1ReplayHead).toContain('Game 1 / 2');
        expect(g1ReplayHead).toContain(`P1 ${rP1.agentName} vs P2 ${rP2.agentName}`);
        expect(await livePage.locator('#live-g1').count()).toBe(0);

        // Clicking Jump to live (Game 2) exits focus-lock and loads Game 2 in the viewer
        await livePage.locator('#live-return-btn').click();
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('live-g1'))
        );
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Hurricane'))
        );

        // Complete RAND match & switch arena to VGC -> focus-lock on Game 2 + History deferred
        await liveClient.completeMatch({
          match: {
            id: 'rand-sse-001',
            ladderId: randLadder.id,
            p1VersionId: rP1.versionId,
            p2VersionId: rP2.versionId,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 22,
            game2Turns: 18,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 640,
            p1Game2PeakRam: 640,
            p2Game1PeakRam: 640,
            p2Game2PeakRam: 640,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 140,
            p2Game1BankSeconds: 140,
            p2Game2BankSeconds: 140,
            p1Game1MeanTurnMillis: 115,
            p1Game2MeanTurnMillis: 115,
            p2Game1MeanTurnMillis: 115,
            p2Game2MeanTurnMillis: 115,
            completedAt: nowSeconds + 2,
          },
        });
        await liveClient.sendHeartbeat({
          heartbeatSeq: 602,
          matchId: 'vgc-sse-003',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 1,
          turn: 3,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 2,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: makeRandSlot(p1Entry),
          p2: makeRandSlot(p2Entry),
        });
        await livePage.waitForSelector('#live-panel-wrap.replay-locked #live-return-btn');
        expect(await livePage.locator('.live-ticker').textContent()).toContain('vgc-sse-003');
        expect(await livePage.locator('#live-return-btn').textContent())
          .toContain('Return to live');
        const g2ReplayHead = await livePage.locator('.live-replay-head').textContent();
        expect(g2ReplayHead).toContain('Game 2 / 2');
        expect(g2ReplayHead).toContain(`P1 ${rP2.agentName} vs P2 ${rP1.agentName}`);
        expect(await livePage.locator('#battles-tbody tr#rand-sse-001').count()).toBe(0);

        // Switching History filter to RAND while focus-locked must not spoil deferred match
        const randFilterResp = livePage.waitForResponse(
          r => r.url().includes('/api/battles.json') && r.url().includes('slot=rand')
        );
        await livePage.locator('label[for="bf-rand"]').click();
        await randFilterResp;
        await livePage.waitForFunction(
          () => (document.getElementById('bf-rand') as HTMLInputElement | undefined)?.checked
        );
        expect(await livePage.locator('#battles-tbody tr#rand-sse-001').count()).toBe(0);
        await livePage.locator('label[for="bf-all"]').click();
        await livePage.waitForFunction(
          () => (document.getElementById('bf-all') as HTMLInputElement | undefined)?.checked
        );

        // Clicking Return to live hides viewer, shows live VGC, and flushes deferred History row
        await livePage.locator('#live-return-btn').click();
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide')) &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('vgc-sse-003'))
        );
        await livePage.waitForSelector('#battles-tbody tr#rand-sse-001');

        // Natural playback finish keeps final frame open ("Replay finished") and flushes History
        await liveClient.sendHeartbeat({
          heartbeatSeq: 603,
          matchId: 'rand-sse-002',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 10,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 3,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: [...randWatchingLines, `|win|${rP1.agentName}`]},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await randFrame!.waitForFunction(
          () => Boolean(document.querySelector('#log')?.textContent?.includes('won the battle'))
        );
        await liveClient.completeMatch({
          match: {
            id: 'rand-sse-002',
            ladderId: randLadder.id,
            p1VersionId: rP1.versionId,
            p2VersionId: rP2.versionId,
            seed: '5,6,7,8',
            game1Outcome: 'W',
            game2Outcome: 'L',
            category: 'WL',
            game1Turns: 10,
            game2Turns: 14,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 640,
            p1Game2PeakRam: 640,
            p2Game1PeakRam: 640,
            p2Game2PeakRam: 640,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 140,
            p2Game1BankSeconds: 140,
            p2Game2BankSeconds: 140,
            p1Game1MeanTurnMillis: 115,
            p1Game2MeanTurnMillis: 115,
            p2Game1MeanTurnMillis: 115,
            p2Game2MeanTurnMillis: 115,
            completedAt: nowSeconds + 4,
          },
        });
        await liveClient.sendHeartbeat({
          heartbeatSeq: 604,
          matchId: 'vgc-sse-004',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 1,
          turn: 2,
          activeSlot: 'p2',
          turnStartedAt: nowSeconds + 4,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: makeRandSlot(p1Entry),
          p2: makeRandSlot(p2Entry),
        });
        await livePage.waitForFunction(
          () => Boolean(document.querySelector('.live-replay-head')?.textContent
            ?.includes('Replay finished'))
        );
        expect(await livePage.locator('#battle-viewer-wrap.hide').count()).toBe(0);
        expect(await livePage.locator('.live-ticker').textContent()).toContain('vgc-sse-004');
        await livePage.waitForSelector('#battles-tbody tr#rand-sse-002');
        await livePage.locator('#live-return-btn').click();
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide'))
        );

        // Deep-linking to `/arena/battles/?slot=vgc#history` (from a ladder's `Battles →` link)
        // pre-filters History via SSR and relies on native `#history` anchoring without an
        // initial `/api/battles.json` round-trip or post-fetch scroll jump.
        const prevViewport = livePage.viewportSize() ?? {width: 1280, height: 720};
        const deepLinkPage = await liveCtx.newPage();
        try {
          await deepLinkPage.setViewportSize({width: prevViewport.width, height: 400});
          const historyApiReqs: string[] = [];
          deepLinkPage.on('request', req => {
            if (req.url().includes('/api/battles.json')) historyApiReqs.push(req.url());
          });
          await deepLinkPage.goto(`${viewBaseUrl}/arena/battles/?slot=vgc#history`, {
            waitUntil: 'domcontentloaded',
          });
          const deepState = await deepLinkPage.evaluate(() => {
            const vgcInput = document.getElementById('bf-vgc') as HTMLInputElement | null;
            const allInput = document.getElementById('bf-all') as HTMLInputElement | null;
            const hist = document.getElementById('history');
            const fmts = Array.from(document.querySelectorAll('#battles-tbody tr.battle-row'))
              .map(r => r.getAttribute('data-fmt'));
            return {
              vgcChecked: Boolean(vgcInput?.checked),
              allChecked: Boolean(allInput?.checked),
              scrollY: window.scrollY,
              histTop: hist ? hist.getBoundingClientRect().top : -1,
              innerHeight: window.innerHeight,
              fmts,
            };
          });
          expect(deepState.vgcChecked).toBe(true);
          expect(deepState.allChecked).toBe(false);
          expect(deepState.fmts.length).toBeGreaterThan(0);
          expect(deepState.fmts.every(f => f === 'vgc')).toBe(true);
          expect(deepState.scrollY).toBeGreaterThan(0);
          expect(deepState.histTop).toBeGreaterThanOrEqual(0);
          expect(deepState.histTop).toBeLessThan(deepState.innerHeight);
          expect(historyApiReqs).toEqual([]);

          await deepLinkPage.locator('label[for="bf-all"]').click();
          await deepLinkPage.waitForFunction(() => location.search === '');
          expect(await deepLinkPage.evaluate(() => location.hash)).toBe('#history');
        } finally {
          await deepLinkPage.close();
        }

        // Legacy `/arena/battles/#vgc` hash links still select VGC and scroll to `#history`.
        await livePage.setViewportSize({width: prevViewport.width, height: 400});
        await livePage.evaluate(() => { window.scrollTo(0, 0); });
        expect(await livePage.evaluate(
          () => document.getElementById('history')!.getBoundingClientRect().top > window.innerHeight
        )).toBe(true);
        const hashFiltered = livePage.waitForResponse(
          r => r.url().includes('/api/battles.json') && r.url().includes('slot=vgc')
        );
        await livePage.evaluate(() => { location.hash = '#vgc'; });
        await hashFiltered;
        await livePage.waitForFunction(() => {
          const input = document.getElementById('bf-vgc') as HTMLInputElement | null;
          const hist = document.getElementById('history');
          return Boolean(
            input?.checked &&
            hist &&
            window.scrollY > 0 &&
            hist.getBoundingClientRect().top < window.innerHeight
          );
        });
        await livePage.setViewportSize(prevViewport);
        await livePage.locator('label[for="bf-all"]').click();
        await livePage.waitForFunction(
          () => (document.getElementById('bf-all') as HTMLInputElement | undefined)?.checked
        );

        // Arena going idle (not stale) holds focus-lock; stale heartbeat exits focus-lock and
        // flushes any deferred match in descending chronological order.
        await liveClient.sendHeartbeat({
          heartbeatSeq: 605,
          matchId: 'rand-sse-003',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 5,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: randWatchingLines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('battle-viewer-wrap')?.classList.contains('hide') &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('rand-sse-003'))
        );
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Thunderbolt'))
        );
        await liveClient.completeMatch({
          match: {
            id: 'rand-sse-003',
            ladderId: randLadder.id,
            p1VersionId: rP1.versionId,
            p2VersionId: rP2.versionId,
            seed: '9,10,11,12',
            game1Outcome: 'W',
            game2Outcome: 'L',
            category: 'WL',
            game1Turns: 10,
            game2Turns: 12,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 640,
            p1Game2PeakRam: 640,
            p2Game1PeakRam: 640,
            p2Game2PeakRam: 640,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 140,
            p2Game1BankSeconds: 140,
            p2Game2BankSeconds: 140,
            p1Game1MeanTurnMillis: 115,
            p1Game2MeanTurnMillis: 115,
            p2Game1MeanTurnMillis: 115,
            p2Game2MeanTurnMillis: 115,
            completedAt: nowSeconds + 6,
          },
        });
        await liveClient.completeMatch({
          match: {
            id: 'vgc-sse-005',
            ladderId: vgcLadder.id,
            p1VersionId: p1Entry.versionId,
            p2VersionId: p2Entry.versionId,
            seed: '13,14,15,16',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 8,
            game2Turns: 9,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 640,
            p1Game2PeakRam: 640,
            p2Game1PeakRam: 640,
            p2Game2PeakRam: 640,
            p1Game1BankSeconds: 50,
            p1Game2BankSeconds: 50,
            p2Game1BankSeconds: 50,
            p2Game2BankSeconds: 50,
            p1Game1MeanTurnMillis: 90,
            p1Game2MeanTurnMillis: 90,
            p2Game1MeanTurnMillis: 90,
            p2Game2MeanTurnMillis: 90,
            p1Game1Pokemon: [{percent: 80, color: 'green'}],
            p2Game1Pokemon: [{percent: 0, color: 'fainted'}],
            completedAt: nowSeconds + 7,
          },
        });
        await liveClient.sendHeartbeat({heartbeatSeq: 606, idle: true});
        await livePage.waitForSelector('#live-panel-wrap.replay-locked #live-return-btn');
        expect(await livePage.locator('.live-ticker').textContent())
          .toContain('No battle currently running');
        expect(await livePage.locator('#battles-tbody tr#rand-sse-003').count()).toBe(0);
        await livePage.waitForSelector('#battles-tbody tr#vgc-sse-005');

        // Stale heartbeat unlocks focus-lock, hides viewer, and flushes rand-sse-003 AFTER
        // newer vgc-sse-005 in descending chronological order.
        viewArena.setLiveState({stale: true, updatedAt: nowSeconds - 300});
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide')) &&
            Boolean(document.getElementById('live-panel')?.textContent
              ?.includes('Arena is offline or idle.'))
        );
        await livePage.waitForSelector('#battles-tbody tr#rand-sse-003');
        const topRowIds = await livePage.locator('#battles-tbody tr.battle-row').evaluateAll(
          rows => rows.slice(0, 2).map(r => r.id)
        );
        expect(topRowIds).toEqual(['vgc-sse-005', 'rand-sse-003']);

        // Tabbing away / backgrounding: (a) returning while the same game is still live seeks
        // the viewer to the latest turn; (b) if the arena switched games/matches or went idle
        // while backgrounded (or if already focus-locked when tabbed away), returning immediately
        // jumps to the latest battle at its latest turn and flushes any deferred history rows.
        const setPageHidden = (hidden: boolean) => livePage.evaluate(h => {
          Object.defineProperty(document, 'hidden', {value: h, configurable: true});
          document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
        await randFrame!.evaluate(() => {
          const w = window as unknown as {
            __msgs?: Array<{type?: string; seekEnd?: boolean}>;
          };
          w.__msgs = [];
          window.addEventListener('message', ev => {
            const d = ev.data as {type?: string; seekEnd?: boolean} | null;
            if (d && typeof d === 'object') w.__msgs!.push({type: d.type, seekEnd: d.seekEnd});
          });
        });

        await liveClient.sendHeartbeat({
          heartbeatSeq: 607,
          matchId: 'rand-sse-004',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 8,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: randWatchingLines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('battle-viewer-wrap')?.classList.contains('hide') &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('rand-sse-004'))
        );
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Thunderbolt'))
        );
        await randFrame!.evaluate(() => {
          (window as unknown as {__msgs: unknown[]}).__msgs.length = 0;
        });

        // (a) Same game progresses while backgrounded -> returning sends `seekEnd`.
        await setPageHidden(true);
        await liveClient.sendHeartbeat({
          heartbeatSeq: 608,
          matchId: 'rand-sse-004',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 2,
          activeSlot: 'p2',
          turnStartedAt: nowSeconds + 8,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {
            lines: [
              ...randWatchingLines,
              '|turn|2',
              '|move|p2a: Charizard|Flamethrower|p1a: Pikachu',
              '|-damage|p1a: Pikachu|10/210',
            ],
          },
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Flamethrower'))
        );
        await setPageHidden(false);
        await randFrame!.waitForFunction(() => (
          window as unknown as {__msgs: Array<{type?: string}>}
        ).__msgs.some(m => m.type === 'seekEnd'));
        expect(await livePage.locator('#live-panel-wrap.replay-locked').count()).toBe(0);

        // (b1) Arena moves to Game 2 while backgrounded -> returning loads Game 2 with
        // `seekEnd: true` instead of staying frozen in focus-lock on Game 1.
        await randFrame!.evaluate(() => {
          (window as unknown as {__msgs: unknown[]}).__msgs.length = 0;
        });
        await setPageHidden(true);
        await liveClient.sendHeartbeat({
          heartbeatSeq: 609,
          matchId: 'rand-sse-004',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 2,
          turn: 1,
          activeSlot: 'p2',
          turnStartedAt: nowSeconds + 8,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          game1Summary: {winnerSlot: 'p1', turns: 22},
          viewer: {lines: randG2Lines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForSelector('#live-panel-wrap.replay-locked .live-ticker');
        await setPageHidden(false);
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('live-g1'))
        );
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Hurricane'))
        );
        const g2LoadMsgs = await randFrame!.evaluate(() => (
          window as unknown as {__msgs: Array<{type?: string; seekEnd?: boolean}>}
        ).__msgs.filter(m => m.type === 'load'));
        expect(g2LoadMsgs.some(m => m.seekEnd === true)).toBe(true);

        // (b2) Match finishes and arena switches to VGC while backgrounded -> returning shows
        // live VGC, hides viewer, and flushes completed RAND match to History.
        await setPageHidden(true);
        await liveClient.completeMatch({
          match: {
            id: 'rand-sse-004',
            ladderId: randLadder.id,
            p1VersionId: rP1.versionId,
            p2VersionId: rP2.versionId,
            seed: '17,18,19,20',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 22,
            game2Turns: 16,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 640,
            p1Game2PeakRam: 640,
            p2Game1PeakRam: 640,
            p2Game2PeakRam: 640,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 140,
            p2Game1BankSeconds: 140,
            p2Game2BankSeconds: 140,
            p1Game1MeanTurnMillis: 115,
            p1Game2MeanTurnMillis: 115,
            p2Game1MeanTurnMillis: 115,
            p2Game2MeanTurnMillis: 115,
            completedAt: nowSeconds + 9,
          },
        });
        await liveClient.sendHeartbeat({
          heartbeatSeq: 610,
          matchId: 'vgc-sse-006',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 1,
          turn: 2,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 9,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: makeRandSlot(p1Entry),
          p2: makeRandSlot(p2Entry),
        });
        await livePage.waitForFunction(
          () => Boolean(document.querySelector('.live-ticker')?.textContent
            ?.includes('vgc-sse-006'))
        );
        await setPageHidden(false);
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide')) &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('vgc-sse-006'))
        );
        await livePage.waitForSelector('#battles-tbody tr#rand-sse-004');

        // (b3) Already focus-locked before tabbing away -> returning unlocks to current idle state.
        await liveClient.sendHeartbeat({
          heartbeatSeq: 611,
          matchId: 'rand-sse-005',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 10,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: randWatchingLines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('battle-viewer-wrap')?.classList.contains('hide') &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('rand-sse-005'))
        );
        await randFrame!.waitForFunction(
          () => Boolean(document.getElementById('log')?.textContent?.includes('Thunderbolt'))
        );
        await liveClient.sendHeartbeat({heartbeatSeq: 612, idle: true});
        await livePage.waitForSelector('#live-panel-wrap.replay-locked #live-return-btn');
        await setPageHidden(true);
        await setPageHidden(false);
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide')) &&
            Boolean(document.getElementById('live-panel')?.textContent
              ?.includes('No battle currently running'))
        );

        // (b4) Wake-from-sleep race: visibilitychange fires while dead SSE socket still reports
        // OPEN, then socket drops and reconnect snapshot delivers a new match -> must catch up
        // instead of replay-locking on the pre-sleep battle.
        await liveClient.sendHeartbeat({
          heartbeatSeq: 613,
          matchId: 'rand-sse-006',
          ladderId: randLadder.id,
          format: randLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 11,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          viewer: {lines: randWatchingLines},
          p1: makeRandSlot(rP1),
          p2: makeRandSlot(rP2),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('battle-viewer-wrap')?.classList.contains('hide') &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('rand-sse-006'))
        );
        await setPageHidden(true);
        await setPageHidden(false);
        for (const sseRes of [...battleSseResponses]) {
          sseRes.end();
        }
        await liveClient.sendHeartbeat({
          heartbeatSeq: 614,
          matchId: 'vgc-sse-007',
          ladderId: vgcLadder.id,
          format: vgcLadder.format,
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds + 12,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          p1: {...makeRandSlot(p1Entry), pokemon: [{percent: 88, color: 'green'}]},
          p2: makeRandSlot(p2Entry),
        });
        await livePage.waitForFunction(
          () => !document.getElementById('live-panel-wrap')?.classList.contains('replay-locked') &&
            Boolean(document.getElementById('battle-viewer-wrap')?.classList.contains('hide')) &&
            Boolean(document.getElementById('live-panel')?.textContent?.includes('vgc-sse-007')),
          {timeout: 8000}
        );
        await livePage.evaluate(() => {
          delete (document as unknown as {hidden?: boolean}).hidden;
        });

        // Re-enable HP % via orb click and verify it carries over to /projects/:slug/ match history
        // and /arena/tournaments/2/ game history too!
        await livePage.locator('#live-panel .hp-orbs').first().click();
        await livePage.goto(`${viewBaseUrl}/projects/${p1Entry.agentSlug}/`, {
          waitUntil: 'domcontentloaded',
        });
        await livePage.locator('label[for="lad-vgc"]').click();
        await livePage.locator('#matches .profile-pane:not(.hide) tr.battle-row td')
          .first()
          .click({timeout: 5000});
        const profileHpPctVisible = await livePage.evaluate(() => {
          const pct = document.querySelector(
            '#matches tr.battle-detail-row:not(.hide) .battle-detail .hp-pct'
          );
          return pct ? getComputedStyle(pct).display !== 'none' : false;
        });
        expect(profileHpPctVisible).toBe(true);

        // Part B: `/arena/tournaments/2/` multi-table spectating, live game-complete & next!
        const t2Entrants = sseDb.getTournamentEntrants('2');
        const eA = t2Entrants[0];
        const eB = t2Entrants[1];
        const eC = t2Entrants[2];
        const eD = t2Entrants[3];

        await liveClient.sendTournamentBroadcast('2', {
          table: 1,
          mode: 'load',
          label: 'Table 1',
          gameId: 't2-e2e-live-1',
          stage: 'Round Robin',
          cycle: 9,
          matchupGame: 1,
          p1: {
            slug: eA.agentSlug,
            name: eA.agentName,
            version: eA.version,
            bankSeconds: 145,
            thinking: true,
            incrementSeconds: 10,
          },
          p2: {
            slug: eB.agentSlug,
            name: eB.agentName,
            version: eB.version,
            bankSeconds: 140,
            thinking: false,
            incrementSeconds: 10,
          },
          lines: ['|gametype|singles', `|player|p1|${eA.agentName}|1`, '|turn|3'],
        });
        await liveClient.sendTournamentBroadcast('2', {
          table: 2,
          idle: true,
          label: 'Table 2',
        });

        await livePage.goto(
          `${viewBaseUrl}/arena/tournaments/2/`,
          {waitUntil: 'domcontentloaded'}
        );
        await livePage.waitForSelector('#standings [data-live-table="1"]');
        expect(await livePage.locator('#clock-name-p1').textContent()).toBe(eA.agentName);

        // Start Table 2 live over SSE with BOTH players thinking simultaneously!
        await liveClient.sendTournamentBroadcast('2', {
          table: 2,
          mode: 'load',
          label: 'Table 2',
          gameId: 't2-e2e-live-2',
          stage: 'Round Robin',
          cycle: 9,
          matchupGame: 2,
          p1: {
            slug: eC.agentSlug,
            name: eC.agentName,
            version: eC.version,
            bankSeconds: 132,
            thinking: true,
            incrementSeconds: 10,
          },
          p2: {
            slug: eD.agentSlug,
            name: eD.agentName,
            version: eD.version,
            bankSeconds: 128,
            thinking: true,
            incrementSeconds: 10,
          },
          lines: ['|gametype|singles', `|player|p1|${eC.agentName}|1`, '|turn|5'],
        });
        await livePage.waitForSelector('#standings [data-live-table="2"]');

        // Click live badge in Standings to spectate Table 2 without refreshing!
        await livePage.locator('#standings [data-live-table="2"]').first().click();
        await livePage.waitForFunction(
          expected => document.getElementById('clock-name-p1')?.textContent === expected,
          eC.agentName
        );
        expect(new URL(livePage.url()).hash).toBe('#table=2');
        expect(await livePage.locator('#clock-name-p2').textContent()).toBe(eD.agentName);
        expect(await livePage.locator('#clock-pill-p1').getAttribute('class')).toContain(
          'thinking'
        );
        expect(await livePage.locator('#clock-pill-p2').getAttribute('class')).toContain(
          'thinking'
        );

        // Verify BOTH sides' timers decrement simultaneously via Playwright virtual clock!
        await livePage.clock.fastForward(1500);
        const c1After = await livePage.locator('#clock-p1').textContent();
        const c2After = await livePage.locator('#clock-p2').textContent();
        expect(c1After).toBe('02:11');
        expect(c2After).toBe('02:07');

        // Direct `#table=2` deep link opens Table 2 immediately without clicking, and `hashchange`
        // switches tables cleanly.
        const deepCtx = await browser.newContext();
        try {
          await deepCtx.route('**/*', async route => {
            const u = new URL(route.request().url());
            if (u.origin !== viewBaseUrl) {
              await route.fulfill({status: 204, body: ''});
              return;
            }
            await route.continue();
          });
          const deepPage = await deepCtx.newPage();
          await deepPage.goto(
            `${viewBaseUrl}/arena/tournaments/2/#table=2`,
            {waitUntil: 'domcontentloaded'}
          );
          await deepPage.waitForFunction(
            expected => document.getElementById('clock-name-p1')?.textContent === expected,
            eC.agentName,
            {timeout: 5000}
          );
          expect(await deepPage.locator('#clock-name-p2').textContent()).toBe(eD.agentName);
          expect(await deepPage.locator('input[data-table-num="2"]').isChecked()).toBe(true);
          await deepPage.evaluate(() => {
            window.location.hash = '#table=1';
          });
          await deepPage.waitForFunction(
            expected => document.getElementById('clock-name-p1')?.textContent === expected,
            eA.agentName,
            {timeout: 5000}
          );
          expect(await deepPage.locator('input[data-table-num="1"]').isChecked()).toBe(true);
        } finally {
          await deepCtx.close();
        }

        // P1 commits its decision mid-turn (empty lines) -> P1 is committed, while P2 keeps
        // its elapsed countdown without jumping back to its 128s start-of-turn bank!
        await liveClient.sendTournamentBroadcast('2', {
          table: 2,
          mode: 'append',
          p1: {
            slug: eC.agentSlug,
            name: eC.agentName,
            version: eC.version,
            bankSeconds: 130,
            thinking: false,
            incrementSeconds: 10,
          },
          p2: {
            slug: eD.agentSlug,
            name: eD.agentName,
            version: eD.version,
            bankSeconds: 128,
            thinking: true,
            incrementSeconds: 10,
          },
          lines: [],
        });
        await livePage.waitForFunction(
          () => document.getElementById('clock-pill-p1')?.classList.contains('committed')
        );
        expect(await livePage.locator('#clock-p1').textContent()).toBe('02:10');
        expect(await livePage.locator('#clock-pill-p2').getAttribute('class')).toContain(
          'thinking'
        );
        expect(await livePage.locator('#clock-p2').textContent()).not.toBe('02:08');

        // Append new protocol lines & clocks to Table 2 -> updates live clocks & Games row!
        await liveClient.sendTournamentBroadcast('2', {
          table: 2,
          mode: 'append',
          p1: {
            slug: eC.agentSlug,
            name: eC.agentName,
            version: eC.version,
            bankSeconds: 118,
            thinking: true,
            incrementSeconds: 10,
          },
          p2: {
            slug: eD.agentSlug,
            name: eD.agentName,
            version: eD.version,
            bankSeconds: 105,
            thinking: true,
            incrementSeconds: 10,
          },
          lines: ['|turn|12'],
        });
        await livePage.waitForFunction(
          () => document.querySelector(
            '#games-tbody tr.live-game-row[data-live-game-table="2"] [data-live-table="2"]'
          )?.getAttribute('title')?.includes('Turn 12')
        );

        // Complete Table 2 game -> updates Standings, Crosstable, and prepends replay row!
        const prevWins = eC.gameWins;
        await liveClient.completeTournamentGame('2', {
          table: 2,
          logs: [JSON.stringify({
            log: [
              '|gametype|singles',
              `|player|p1|${eC.agentName}|1`,
              `|player|p2|${eD.agentName}|2`,
              '|turn|12',
              `|win|${eC.agentName}`,
            ],
          })],
          game: {
            id: 't2-e2e-live-2',
            stage: 'Round Robin',
            cycle: 9,
            matchupGame: 2,
            outcome: 'W',
            p1: {versionId: eC.versionId},
            p2: {versionId: eD.versionId},
            games: [
              {
                gameNumber: 1,
                seed: '9,8,7,6',
                outcome: 'W',
                turns: 12,
                endReason: 'normal',
                p1: {
                  bankSeconds: 118,
                  meanTurnMillis: 310,
                  peakRam: 4096,
                  pokemon: [
                    {percent: 73, color: 'green'},
                    {percent: 0, color: 'fainted'},
                  ],
                },
                p2: {
                  bankSeconds: 105,
                  meanTurnMillis: 420,
                  peakRam: 3072,
                  pokemon: [
                    {percent: 0, color: 'fainted'},
                    {percent: 0, color: 'fainted'},
                  ],
                },
              },
            ],
            completedAt: nowSeconds + 10,
          },
        });

        await livePage.waitForSelector('#games-tbody tr[data-game-id="t2-e2e-live-2"]');
        expect(await livePage.locator('#standings').textContent()).toContain(
          `${prevWins + 1}–`
        );

        // Click the newly prepended game row -> expands telemetry + inline replay viewer!
        await livePage.locator(
          '#games-tbody tr[data-game-id="t2-e2e-live-2"] td'
        ).first().click();
        const expandedGameDetail = livePage.locator(
          '#games-tbody tr[data-detail-for="t2-e2e-live-2"]:not(.hide)'
        );
        const detailText = await expandedGameDetail.textContent();
        expect(detailText).not.toContain('Seed:');
        expect(detailText).not.toContain('9,8,7,6');
        expect(detailText).toContain('12 turns');
        expect(detailText).toContain('310 ms/turn');
        expect(detailText).toContain('4,096 MiB');
        expect(await livePage.evaluate(() => {
          const pct = document.querySelector(
            '#games-tbody tr[data-detail-for="t2-e2e-live-2"] .battle-detail .hp-pct'
          );
          return {
            text: pct?.textContent ?? '',
            visible: pct ? getComputedStyle(pct).display !== 'none' : false,
          };
        })).toEqual({text: '73%', visible: true});
        await livePage.evaluate(() => localStorage.removeItem('pkmn-live-hp-percent'));
        await livePage.waitForSelector(
          '#games-tbody tr[data-detail-for="t2-e2e-live-2"] iframe.replay-viewer-frame'
        );

        // Switch #live back to active Table 1, then start the next battle on Table 1
        // -> #live immediately transitions to the new battle without refreshing!
        await livePage.locator('#series-right [data-live-table="1"]').click();
        await livePage.waitForFunction(
          expected => document.getElementById('clock-name-p1')?.textContent === expected,
          eA.agentName
        );
        await liveClient.sendTournamentBroadcast('2', {
          table: 1,
          mode: 'load',
          label: 'Table 1',
          gameId: 't2-e2e-live-3',
          stage: 'Round Robin',
          cycle: 9,
          matchupGame: 3,
          p1: {
            slug: eB.agentSlug,
            name: eB.agentName,
            version: eB.version,
            bankSeconds: 150,
            thinking: true,
            incrementSeconds: 10,
          },
          p2: {
            slug: eC.agentSlug,
            name: eC.agentName,
            version: eC.version,
            bankSeconds: 150,
            thinking: false,
            incrementSeconds: 10,
          },
          lines: ['|gametype|singles', `|player|p1|${eB.agentName}|1`, '|turn|1'],
        });
        await livePage.waitForFunction(
          expected => document.getElementById('clock-name-p1')?.textContent === expected,
          eB.agentName
        );
        expect(await livePage.locator('#clock-name-p2').textContent()).toBe(eC.agentName);
        expect(
          await livePage.evaluate<number>(
            'document.documentElement.scrollWidth - window.innerWidth'
          )
        ).toBeLessThanOrEqual(0);
        expect(liveErrors).toEqual([]);

        // Verify client-side local timezone conversion in a non-UTC browser (`America/New_York`)
        // across SSR `<time data-epoch>`, `[data-title-tmpl]` tooltips, and dynamic client rows.
        const midnightUtc = Date.UTC(2026, 3, 1, 0, 0, 0) / 1000;
        const t3Start = Date.UTC(2026, 3, 2, 0, 0, 0) / 1000;
        sseDb.upsertTournament({
          id: '3',
          name: 'Tournament #3: Scheduled Gen 3 OU',
          format: 'gen3ou',
          version: '0.11.0',
          gamesPerMatchup: 4,
          parallelTables: 2,
          hardware: 'GCP L4 Spot',
          status: 'scheduled',
          startsAt: t3Start,
        });

        const nyCtx = await browser.newContext({
          viewport: {width: 1280, height: 800},
          timezoneId: 'America/New_York',
          locale: 'en-US',
        });
        try {
          await nyCtx.route('**/*', async route => {
            const u = new URL(route.request().url());
            if (u.origin !== viewBaseUrl) {
              await route.fulfill({status: 204, body: ''});
              return;
            }
            await route.continue();
          });
          const nyPage = await nyCtx.newPage();
          const nyErrors: string[] = [];
          nyPage.on('console', msg => {
            if (msg.type() === 'error') nyErrors.push(msg.text());
          });
          nyPage.on('pageerror', err => nyErrors.push(err.message));

          await nyPage.goto(`${viewBaseUrl}/arena/tournaments/3/`, {waitUntil: 'domcontentloaded'});
          const t3Meta = await nyPage.locator('.tour-meta').first().textContent();
          expect(t3Meta).toContain('Starts 2026-04-01 20:00 EDT');
          expect(t3Meta).toContain('Entries close 2026-03-31 20:00 EDT');
          expect(t3Meta).not.toContain('UTC');

          await nyPage.goto(`${viewBaseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
          const hubT3Date = nyPage.locator(`time[data-epoch="${t3Start}"]`).first();
          expect(await hubT3Date.textContent()).toBe('2026-04-01');
          expect(await hubT3Date.getAttribute('title')).toBe('Starts 2026-04-01 20:00:00 EDT');

          await nyPage.goto(`${viewBaseUrl}/arena/battles/`, {waitUntil: 'domcontentloaded'});
          await nyPage.locator('#battles-tbody tr#vgc-sse-live-001 td').first().click();
          const detailTime = await nyPage.locator(
            '#battles-tbody tr[data-detail-for="vgc-sse-live-001"] .battle-detail-meta time'
          ).textContent();
          expect(detailTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (?:EDT|EST)$/);
          const rowTitle = await nyPage.locator(
            '#battles-tbody tr#vgc-sse-live-001 td[data-ts]'
          ).getAttribute('title');
          expect(rowTitle).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (?:EDT|EST)$/);

          const dynamicText = await nyPage.evaluate(
            ep => {
              const w = window as unknown as {
                pkmnTime: {
                  date: (s: number) => string;
                  dateTime: (s: number) => string;
                  timestamp: (s: number) => string;
                  text: (s: string) => string;
                };
              };
              return {
                date: w.pkmnTime.date(ep),
                dateTime: w.pkmnTime.dateTime(ep),
                timestamp: w.pkmnTime.timestamp(ep),
                text: w.pkmnTime.text('Entries closed at 2026-04-01 00:00 UTC.'),
              };
            },
            midnightUtc
          );
          expect(dynamicText).toEqual({
            date: '2026-03-31',
            dateTime: '2026-03-31 20:00 EDT',
            timestamp: '2026-03-31 20:00:00 EDT',
            text: 'Entries closed at 2026-03-31 20:00 EDT.',
          });
          expect(nyErrors).toEqual([]);
        } finally {
          await nyCtx.close();
        }

        // Part C: `/arena/viewer/` splits omniscient `|split|pN` logs without duplicating switches
        const viewerPage = await liveCtx.newPage();
        try {
          await viewerPage.goto(`${viewBaseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
          const rendered = await viewerPage.evaluate(() => new Promise<{
            p1Log: string;
            p2Log: string;
          }>((resolve, reject) => {
            const iframe = document.createElement('iframe');
            iframe.src = '/arena/viewer/';
            iframe.setAttribute('sandbox', 'allow-scripts');
            document.body.appendChild(iframe);
            const timer = setTimeout(() => reject(new Error('Viewer timed out')), 8000);
            const onMsg = (ev: MessageEvent) => {
              if (ev.source !== iframe.contentWindow) return;
              const data = ev.data as {type?: string};
              if (data?.type === 'ready') {
                iframe.contentWindow!.postMessage({
                  type: 'load',
                  lines: [
                    '|start',
                    '|split|p1',
                    '|switch|p1a: Tauros|Tauros|353/353',
                    '|switch|p1a: Tauros|Tauros|100/100',
                    '|split|p2',
                    '|switch|p2a: Chansey|Chansey|703/703',
                    '|switch|p2a: Chansey|Chansey|100/100',
                    '|turn|1',
                  ],
                  live: false,
                  side: 'p1',
                }, '*');
              } else if (data?.type === 'playback') {
                window.removeEventListener('message', onMsg);
                clearTimeout(timer);
                resolve({p1Log: 'loaded', p2Log: 'loaded'});
              }
            };
            window.addEventListener('message', onMsg);
          }));
          expect(rendered.p1Log).toBe('loaded');

          const frame = viewerPage.frameLocator('iframe[src="/arena/viewer/"]');
          expect(await frame.locator('#log .battle-history').count()).toBe(3);
          const p1Text = await frame.locator('#log').innerText();
          expect(p1Text).toContain('353/353');
          expect(p1Text).not.toContain('703/703');

          await frame.locator('button[data-action="switch"]').click();
          expect(await frame.locator('#log .battle-history').count()).toBe(3);
          const p2Text = await frame.locator('#log').innerText();
          expect(p2Text).toContain('703/703');
          expect(p2Text).not.toContain('353/353');
        } finally {
          await viewerPage.close();
        }

        // Part D: Single `HttpOnly` `pkmn_session` cookie SSRs `#account-link` at 0 ms on both
        // pre-built essays (`/`) and dynamic pages (`/arena/`), with `Vary: Cookie`, image-error
        // fallback to `.account-icon`, and immediate signed-out render after logout
        const avatarCtx = await browser.newContext({
          viewport: {width: 1280, height: 800},
          colorScheme: 'light',
        });
        try {
          const tinyPng = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAAB' +
            'JRU5ErkJggg==',
            'base64'
          );
          let failAvatar = false;
          await avatarCtx.route('**/*', async route => {
            const u = new URL(route.request().url());
            if (u.origin !== viewBaseUrl) {
              if (!failAvatar && u.hostname === 'avatars.githubusercontent.com') {
                await route.fulfill({status: 200, contentType: 'image/png', body: tinyPng});
                return;
              }
              await route.fulfill({status: 204, body: ''});
              return;
            }
            await route.continue();
          });

          const avatarUrl = 'https://avatars.githubusercontent.com/u/117249?s=64';
          const sessionToken = auth.signToken(
            {github: {id: 117249, login: 'scheibo'}, exp: Math.floor(Date.now() / 1000) + 3600},
            E2E_AUTH.sessionSecret
          );
          await avatarCtx.addCookies([{
            name: auth.SESSION_COOKIE,
            value: encodeURIComponent(sessionToken),
            url: viewBaseUrl,
            httpOnly: true,
          }]);

          const avatarPage = await avatarCtx.newPage();
          const avatarErrors: string[] = [];
          avatarPage.on('pageerror', err => avatarErrors.push(err.message));
          avatarPage.on('console', msg => {
            if (msg.type() === 'error') avatarErrors.push(msg.text());
          });

          for (const targetPath of ['/', '/arena/']) {
            const res = await avatarPage.goto(
              `${viewBaseUrl}${targetPath}`,
              {waitUntil: 'domcontentloaded'}
            );
            expect(res?.headers().vary).toBe('Cookie');
            const ssrState = await avatarPage.evaluate(() => {
              const acc = document.getElementById('account-link')!;
              const svg = acc.querySelector('.account-icon')!;
              const img = acc.querySelector('img');
              const preload = document.querySelector('link[rel="preload"][as="image"]');
              return {
                preloadHref: preload?.getAttribute('href'),
                hasAvatar: acc.classList.contains('has-avatar'),
                title: acc.getAttribute('title'),
                imgSrc: img?.getAttribute('src'),
                svgDisplay: getComputedStyle(svg).display,
              };
            });
            expect(ssrState).toEqual({
              preloadHref: avatarUrl,
              hasAvatar: true,
              title: 'Account (@scheibo)',
              imgSrc: avatarUrl,
              svgDisplay: 'none',
            });
          }

          // Image error falls back to `.account-icon` cleanly
          failAvatar = true;
          await avatarPage.goto(`${viewBaseUrl}/`, {waitUntil: 'load'});
          await avatarPage.waitForFunction(
            () => !document.getElementById('account-link')?.classList.contains('has-avatar')
          );
          const fallbackState = await avatarPage.evaluate(() => {
            const acc = document.getElementById('account-link')!;
            const svg = acc.querySelector('.account-icon')!;
            return {
              hasImg: Boolean(acc.querySelector('img')),
              svgDisplay: getComputedStyle(svg).display,
            };
          });
          expect(fallbackState).toEqual({hasImg: false, svgDisplay: 'block'});

          // Logout clears `pkmn_session` so `/` and `/arena/` immediately render `.account-icon`
          failAvatar = false;
          const logoutRes = await avatarPage.evaluate(async () => {
            const r = await fetch('/auth/logout?return_to=%2F', {method: 'POST'});
            return r.status;
          });
          expect(logoutRes).toBe(200);
          for (const targetPath of ['/', '/arena/']) {
            await avatarPage.goto(
              `${viewBaseUrl}${targetPath}`,
              {waitUntil: 'domcontentloaded'}
            );
            const loggedOut = await avatarPage.evaluate(() => {
              const acc = document.getElementById('account-link')!;
              const svg = acc.querySelector('.account-icon')!;
              return {
                hasAvatar: acc.classList.contains('has-avatar'),
                hasImg: Boolean(acc.querySelector('img')),
                svgDisplay: getComputedStyle(svg).display,
              };
            });
            expect(loggedOut).toEqual({hasAvatar: false, hasImg: false, svgDisplay: 'block'});
          }
          expect(avatarErrors).toEqual([]);
        } finally {
          await avatarCtx.close();
        }

        // Verify project profile logos reserve their exact final layout box before the image
        // finishes downloading (zero vertical layout shift across desktop and phone viewports).
        sseDb.db.prepare("UPDATE agents SET logo = 'metamon.webp' WHERE slug = 'metamon'").run();
        for (const vp of [{width: 1280, height: 900}, {width: 375, height: 667}]) {
          const logoCtx = await browser.newContext({viewport: vp});
          try {
            const logoPage = await logoCtx.newPage();
            let releaseLogo: (() => void) | undefined;
            let resolveRequested: (() => void) | undefined;
            const logoRequested = new Promise<void>(resolve => {
              resolveRequested = resolve;
            });
            await logoPage.route('**/projects/metamon.webp*', async route => {
              resolveRequested?.();
              await new Promise<void>(r => {
                releaseLogo = r;
              });
              await route.continue();
            });
            await logoPage.goto(
              `${viewBaseUrl}/projects/metamon/`,
              {waitUntil: 'domcontentloaded'}
            );
            await logoRequested;
            const pre = await logoPage.evaluate(() => {
              const img = document.querySelector<HTMLImageElement>('img.project-logo')!;
              const r = img.getBoundingClientRect();
              const overviewTop = document.getElementById('overview')!.getBoundingClientRect().top;
              return {
                complete: img.complete,
                w: Math.round(r.width),
                h: Math.round(r.height),
                overviewTop: Math.round(overviewTop),
              };
            });
            expect(pre.complete).toBe(false);
            expect(pre.w).toBeGreaterThan(0);
            expect(pre.h).toBeGreaterThan(0);
            releaseLogo!();
            await logoPage.waitForFunction(() => {
              const img = document.querySelector<HTMLImageElement>('img.project-logo');
              return Boolean(img?.complete && img.naturalWidth > 0);
            });
            const post = await logoPage.evaluate(() => {
              const r = document.querySelector('img.project-logo')!.getBoundingClientRect();
              const overviewTop = document.getElementById('overview')!.getBoundingClientRect().top;
              return {
                w: Math.round(r.width),
                h: Math.round(r.height),
                overviewTop: Math.round(overviewTop),
              };
            });
            expect(post).toEqual({w: pre.w, h: pre.h, overviewTop: pre.overviewTop});
          } finally {
            await logoCtx.close();
          }
        }

        // Themed SVG project logos (`magpie.svg`) must follow manual `#theme-toggle` overrides
        // even when the OS `prefers-color-scheme` is the opposite theme.
        sseDb.db.prepare("UPDATE agents SET logo = 'magpie.svg' WHERE slug = 'jaxcalibur'").run();
        const svgLogoCtx = await browser.newContext({
          viewport: {width: 1280, height: 900},
          colorScheme: 'light',
        });
        try {
          const svgLogoPage = await svgLogoCtx.newPage();
          await svgLogoPage.goto(`${viewBaseUrl}/projects/jaxcalibur/`, {waitUntil: 'load'});
          const inspectVisibleLogo = () => svgLogoPage.evaluate(() => {
            const light = document.querySelector<HTMLImageElement>('img.project-logo-light')!;
            const dark = document.querySelector<HTMLImageElement>('img.project-logo-dark')!;
            const lightDisplay = getComputedStyle(light).display;
            const darkDisplay = getComputedStyle(dark).display;
            const visible = lightDisplay !== 'none' ? light : dark;
            const canvas = document.createElement('canvas');
            canvas.width = 100;
            canvas.height = 100;
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(visible, 0, 0, 100, 100);
            const {data} = ctx.getImageData(0, 0, 100, 100);
            let darkInk = 0;
            let lightInk = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] < 200) continue;
              const r = data[i];
              const g = data[i + 1];
              const b = data[i + 2];
              if (r < 40 && g < 40 && b < 40) darkInk++;
              if (r > 220 && g > 220 && b > 220) lightInk++;
            }
            return {
              theme: document.documentElement.getAttribute('data-theme'),
              lightDisplay,
              darkDisplay,
              darkInk,
              lightInk,
            };
          });

          const sysLight = await inspectVisibleLogo();
          expect(sysLight.theme).toBe('light');
          expect(sysLight.lightDisplay).toBe('block');
          expect(sysLight.darkDisplay).toBe('none');
          expect(sysLight.darkInk).toBeGreaterThan(200);
          expect(sysLight.lightInk).toBe(0);

          // Light OS + Manual Dark override -> dark SVG variant (`#f5f6f8` ink) must render
          await svgLogoPage.locator('#theme-toggle').click();
          await svgLogoPage.waitForFunction(() => {
            const dark = document.querySelector<HTMLImageElement>('img.project-logo-dark');
            return Boolean(
              dark && getComputedStyle(dark).display === 'block' &&
              dark.complete && dark.naturalWidth > 0
            );
          });
          const manualDark = await inspectVisibleLogo();
          expect(manualDark.theme).toBe('dark');
          expect(manualDark.lightDisplay).toBe('none');
          expect(manualDark.darkDisplay).toBe('block');
          expect(manualDark.lightInk).toBeGreaterThan(200);
          expect(manualDark.darkInk).toBe(0);

          // Dark OS + Manual Light override -> light SVG variant (`#121316` ink) must render
          await svgLogoPage.emulateMedia({colorScheme: 'dark'});
          for (let i = 0; i < 3; i++) {
            const mode = await svgLogoPage.evaluate(
              () => document.documentElement.getAttribute('data-theme-mode')
            );
            if (mode === 'light') break;
            await svgLogoPage.locator('#theme-toggle').click();
          }
          await svgLogoPage.waitForFunction(() => {
            const light = document.querySelector<HTMLImageElement>('img.project-logo-light');
            return Boolean(
              light && getComputedStyle(light).display === 'block' &&
              light.complete && light.naturalWidth > 0
            );
          });
          const manualLight = await inspectVisibleLogo();
          expect(manualLight.theme).toBe('light');
          expect(manualLight.lightDisplay).toBe('block');
          expect(manualLight.darkDisplay).toBe('none');
          expect(manualLight.darkInk).toBeGreaterThan(200);
          expect(manualLight.lightInk).toBe(0);
        } finally {
          await svgLogoCtx.close();
        }

        await liveCtx.close();
      } finally {
        await browser.close();
        viewArena.close();
        viewServer.closeAllConnections();
        await new Promise<void>(resolve => viewServer.close(() => resolve()));
      }
    } finally {
      sseDb.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 60_000);

  test('/arena/viewer/ seekEnd fast-forwards live Battle without restarting ended', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-seek-'));
    viewer.renderPage(tmpDir);
    const viewerHtml = fs.readFileSync(path.join(tmpDir, 'arena', 'viewer', 'index.html'), 'utf8');
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (pathname === '/arena/viewer/' || pathname === '/arena/viewer/index.html') {
        res.end(viewerHtml);
        return;
      }
      res.end('<!doctype html><html><body></body></html>');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    const browser = await chromium.launch({args: ['--disable-gpu']});
    try {
      const ctx = await browser.newContext({viewport: {width: 800, height: 600}});
      const page = await ctx.newPage();
      await page.route('https://play.pokemonshowdown.com/**', async route => {
        const url = route.request().url();
        if (new URL(url).pathname.endsWith('/js/battle.js')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/javascript',
            body: `
              window.$ = el => el;
              window.BattleSound = { setMute() {} };
              window.Battle = class {
                constructor(opts) {
                  this.stepQueue = opts.log.slice();
                  this.paused = Boolean(opts.paused);
                  this.started = false;
                  this.ended = false;
                  this.atQueueEnd = false;
                  this.seeking = null;
                  this.turn = 0;
                  this.scene = { updateAcceleration() {} };
                  this.seekTurns = [];
                  this.playCalls = 0;
                  this.subs = [];
                  window.__stubBattle = this;
                }
                subscribe(fn) { this.subs.push(fn); }
                setViewpoint() {}
                setMute() {}
                add(line) { this.stepQueue.push(line); this.atQueueEnd = false; }
                seekTurn(t) {
                  this.seekTurns.push(t);
                  this.started = true;
                  this.paused = true;
                  if (t === Infinity) {
                    for (const line of this.stepQueue) {
                      if (line.startsWith('|turn|')) this.turn = Number(line.slice(6));
                    }
                    this.atQueueEnd = true;
                  }
                }
                pause() { this.paused = true; }
                play() { this.playCalls++; this.paused = false; }
                destroy() {}
              };
            `,
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: url.includes('.css') ? 'text/css' : 'application/javascript',
          body: '',
        });
      });
      await page.goto(`${baseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
      await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const iframe = document.createElement('iframe');
        iframe.id = 'seek-viewer';
        iframe.src = '/arena/viewer/';
        iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
        document.body.appendChild(iframe);
        const timer = setTimeout(() => reject(new Error('Seek viewer timed out')), 8000);
        const onMsg = (ev: MessageEvent) => {
          if (ev.source !== iframe.contentWindow) return;
          const data = ev.data as {type?: string};
          if (data?.type === 'ready') {
            iframe.contentWindow!.postMessage({
              type: 'load',
              lines: ['|start', '|turn|1'],
              live: true,
              seekEnd: true,
              side: 'p1',
            }, '*');
          } else if (data?.type === 'playback') {
            window.removeEventListener('message', onMsg);
            clearTimeout(timer);
            resolve();
          }
        };
        window.addEventListener('message', onMsg);
      }));
      const seekFrameHandle = await page.locator('#seek-viewer').elementHandle();
      const seekFrame = (await seekFrameHandle.contentFrame())!;
      interface StubBattle {
        paused: boolean;
        ended: boolean;
        atQueueEnd: boolean;
        seekTurns: number[];
        playCalls: number;
      }
      await seekFrame.evaluate(() => {
        const b = (window as unknown as {__stubBattle: StubBattle}).__stubBattle;
        b.paused = true;
        b.seekTurns = [];
        b.playCalls = 0;
      });
      await page.evaluate(() => {
        const iframe = document.getElementById('seek-viewer') as HTMLIFrameElement;
        iframe.contentWindow!.postMessage({type: 'append', lines: ['|turn|5']}, '*');
        iframe.contentWindow!.postMessage({type: 'seekEnd'}, '*');
      });
      await seekFrame.waitForFunction(
        () => (document.getElementById('turn')?.textContent || '') === 'Turn 5'
      );
      const liveState = await seekFrame.evaluate(() => {
        const b = (window as unknown as {__stubBattle: StubBattle}).__stubBattle;
        return {
          paused: b.paused,
          seekTurns: b.seekTurns,
          playCalls: b.playCalls,
          following: document.getElementById('live')?.dataset.following,
        };
      });
      expect(liveState).toEqual({
        paused: false,
        seekTurns: [Infinity],
        playCalls: 1,
        following: 'true',
      });

      // When the live battle has already ended at queue end, seekEnd must not call battle.play().
      await seekFrame.evaluate(() => {
        const b = (window as unknown as {__stubBattle: StubBattle}).__stubBattle;
        b.ended = true;
        b.atQueueEnd = true;
        b.paused = true;
        b.seekTurns = [];
        b.playCalls = 0;
      });
      await page.evaluate(() => {
        const iframe = document.getElementById('seek-viewer') as HTMLIFrameElement;
        iframe.contentWindow!.postMessage({type: 'seekEnd'}, '*');
      });
      await seekFrame.waitForFunction(() => {
        const b = (window as unknown as {__stubBattle: StubBattle}).__stubBattle;
        return b.seekTurns.length === 1;
      });
      const endedState = await seekFrame.evaluate(() => {
        const b = (window as unknown as {__stubBattle: StubBattle}).__stubBattle;
        return {paused: b.paused, seekTurns: b.seekTurns, playCalls: b.playCalls};
      });
      expect(endedState).toEqual({paused: true, seekTurns: [Infinity], playCalls: 0});
      await ctx.close();
    } finally {
      await browser.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('/arena/viewer/ bundles arena randbats tooltips over postMessage', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-randbats-'));
    let server: http.Server | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      viewer.renderPage(tmpDir);
      const viewerHtml = fs.readFileSync(
        path.join(tmpDir, 'arena', 'viewer', 'index.html'),
        'utf8'
      );
      const randbatsJson = fs.readFileSync(
        path.join(tmpDir, 'arena', 'viewer', 'randbats', 'gen9randombattle.json'),
        'utf8'
      );
      const fetchedPaths: string[] = [];
      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        fetchedPaths.push(pathname);
        if (pathname === '/arena/viewer/' || pathname === '/arena/viewer/index.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(viewerHtml);
          return;
        }
        if (pathname === '/arena/viewer/randbats/gen9randombattle.json') {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(randbatsJson);
          return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><html><body></body></html>');
      });
      const srv = server;
      await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(srv.address() as {port: number}).port}`;
      browser = await chromium.launch({args: ['--disable-gpu']});
      const ctx = await browser.newContext({viewport: {width: 800, height: 600}});
      const page = await ctx.newPage();
      const disallowedUrls: string[] = [];
      await page.route('**/*', async route => {
        const url = route.request().url();
        if (url.startsWith(baseUrl)) {
          await route.continue();
          return;
        }
        if (!url.startsWith('https://play.pokemonshowdown.com/')) {
          disallowedUrls.push(url);
          await route.abort();
          return;
        }
        if (new URL(url).pathname.endsWith('/js/battle.js')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/javascript',
            body: `
              window.$ = el => el;
              window.toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
              const SPECIES = {
                milotic: {
                  name: 'Milotic',
                  baseSpecies: 'Milotic',
                  forme: '',
                  baseStats: {hp: 95, atk: 60, def: 79, spa: 100, spd: 125, spe: 81},
                },
                arceusdragon: {
                  name: 'Arceus-Dragon',
                  baseSpecies: 'Arceus',
                  forme: 'Dragon',
                  baseStats: {hp: 120, atk: 120, def: 120, spa: 120, spd: 120, spe: 120},
                },
                zoroark: {
                  name: 'Zoroark',
                  baseSpecies: 'Zoroark',
                  forme: '',
                  baseStats: {hp: 60, atk: 105, def: 60, spa: 120, spd: 60, spe: 105},
                },
                dudunsparce: {
                  name: 'Dudunsparce',
                  baseSpecies: 'Dudunsparce',
                  forme: '',
                  baseStats: {hp: 125, atk: 100, def: 80, spa: 85, spd: 75, spe: 55},
                },
                dudunsparcethreesegment: {
                  name: 'Dudunsparce-Three-Segment',
                  baseSpecies: 'Dudunsparce',
                  forme: 'Three-Segment',
                  baseStats: {hp: 125, atk: 100, def: 80, spa: 85, spd: 75, spe: 55},
                },
              };
              const getSpecies = name => SPECIES[window.toID(name)] || {
                name: String(name || ''),
                baseSpecies: String(name || '').split('-')[0],
                forme: '',
                baseStats: {hp: 80, atk: 80, def: 80, spa: 80, spd: 80, spe: 80},
              };
              window.Dex = {
                statNamesExceptHP: ['atk', 'def', 'spa', 'spd', 'spe'],
                species: {get: getSpecies},
                forGen: () => ({species: {get: getSpecies}}),
              };
              window.BattleTextParser = {
                statShortName: stat => ({
                  atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe', spc: 'Spc',
                })[stat] || stat,
              };
              window.BattleTooltips = function (battle) { this.battle = battle; };
              window.BattleTooltips.prototype.showPokemonTooltip = function (clientPokemon) {
                return '<h2>' + clientPokemon.speciesForme + '</h2>';
              };
              window.BattleSound = { setMute() {} };
              window.Battle = class {
                constructor(opts) {
                  this.stepQueue = opts.log.slice();
                  this.paused = Boolean(opts.paused);
                  this.started = false;
                  this.ended = false;
                  this.atQueueEnd = false;
                  this.seeking = null;
                  this.turn = 0;
                  this.tier = '[Gen 9] Random Battle';
                  this.gameType = 'singles';
                  this.scene = { updateAcceleration() {} };
                  window.__stubBattle = this;
                }
                subscribe() {}
                setViewpoint() {}
                setMute() {}
                add() {}
                seekTurn() {}
                pause() {}
                play() {}
                destroy() {}
              };
            `,
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: url.includes('.css') ? 'text/css' : 'application/javascript',
          body: '',
        });
      });

      await page.goto(`${baseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
      await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const iframe = document.createElement('iframe');
        iframe.id = 'randbats-viewer';
        iframe.src = '/arena/viewer/';
        iframe.setAttribute('sandbox', 'allow-scripts');
        document.body.appendChild(iframe);
        const timer = setTimeout(() => reject(new Error('Randbats viewer timed out')), 8000);
        const onMsg = (ev: MessageEvent) => {
          if (ev.source !== iframe.contentWindow) return;
          const data = ev.data as {type?: string; format?: string};
          if (data?.type === 'ready') {
            iframe.contentWindow!.postMessage({
              type: 'load',
              lines: [
                '|gametype|singles',
                '|gen|9',
                '|tier|[Gen 9] Random Battle',
                '|start',
                '|turn|1',
              ],
              live: false,
              side: 'p1',
            }, '*');
          } else if (data?.type === 'randbats' && data.format === 'gen9randombattle') {
            fetch('/arena/viewer/randbats/' + data.format + '.json')
              .then(r => r.json())
              .then(payload => {
                iframe.contentWindow!.postMessage(
                  {type: 'randbats', format: data.format, data: payload},
                  '*'
                );
                window.removeEventListener('message', onMsg);
                clearTimeout(timer);
                resolve();
              })
              .catch(reject);
          }
        };
        window.addEventListener('message', onMsg);
      }));

      const frameHandle = await page.locator('#randbats-viewer').elementHandle();
      const frame = (await frameHandle.contentFrame())!;
      await frame.waitForFunction(() => {
        const w = window as unknown as {
          BattleTooltips: new (b: unknown) => {
            showPokemonTooltip: (c: unknown, s?: unknown) => string;
          };
          __stubBattle: unknown;
        };
        const html = new w.BattleTooltips(w.__stubBattle).showPokemonTooltip(
          {speciesForme: 'Milotic', level: 83, volatiles: {}, moveTrack: []},
          null
        );
        return html.includes('randbats-tooltip');
      });

      const results = await frame.evaluate(() => {
        const w = window as unknown as {
          BattleTooltips: new (b: unknown) => {
            showPokemonTooltip: (c: unknown, s?: unknown) => string;
          };
          __stubBattle: {tier: string; gameType: string};
        };
        const tooltips = new w.BattleTooltips(w.__stubBattle);
        const milotic = tooltips.showPokemonTooltip(
          {speciesForme: 'Milotic', level: 83, volatiles: {}, moveTrack: [['Scald', 1]]},
          null
        );
        const miloticKnown = tooltips.showPokemonTooltip(
          {speciesForme: 'Milotic', level: 83, volatiles: {}, moveTrack: []},
          {ident: 'p1: Milotic'}
        );
        const arceusFiltered = tooltips.showPokemonTooltip(
          {
            speciesForme: 'Arceus-Dragon',
            level: 71,
            volatiles: {},
            terastallized: 'Fire',
            moveTrack: [['Swords Dance', 1]],
          },
          null
        );
        const zoroarkIllusion = tooltips.showPokemonTooltip(
          {speciesForme: 'Zoroark', level: 77, volatiles: {}, moveTrack: []},
          null
        );
        const dudunsparceCosmetic = tooltips.showPokemonTooltip(
          {speciesForme: 'Dudunsparce-Three-Segment', level: 83, volatiles: {}, moveTrack: []},
          null
        );
        w.__stubBattle.tier = '[Gen 9] OU';
        const nonRandom = tooltips.showPokemonTooltip(
          {speciesForme: 'Milotic', level: 83, volatiles: {}, moveTrack: []},
          null
        );
        return {
          milotic,
          miloticKnown,
          arceusFiltered,
          zoroarkIllusion,
          dudunsparceCosmetic,
          nonRandom,
        };
      });

      expect(disallowedUrls).toEqual([]);
      expect(fetchedPaths).toContain('/arena/viewer/randbats/gen9randombattle.json');

      expect(results.milotic).toContain('class="randbats-tooltip"');
      expect(results.milotic).toContain('Bulky Attacker');
      expect(results.milotic).toContain('Competitive');
      expect(results.milotic).toContain('Leftovers');
      expect(results.milotic).toContain('Dragon');
      expect(results.milotic).toContain('Steel');
      expect(results.milotic).toContain('Ice Beam');
      expect(results.milotic).toContain('Atk&nbsp;</small><i>147</i>');
      expect(results.milotic).toContain('Def&nbsp;</small>179');
      expect(results.milotic).toContain('Spe&nbsp;</small><i>182</i>');

      expect(results.miloticKnown).not.toContain('class="randbats-tooltip"');
      expect(results.miloticKnown).not.toContain('Bulky Attacker');

      expect(results.arceusFiltered).toContain('Setup Sweeper');
      expect(results.arceusFiltered).not.toContain('Bulky Setup');

      expect(results.zoroarkIllusion).toContain('class="randbats-tooltip"');
      expect(results.zoroarkIllusion).toContain('Illusion');
      // Stats computed at clientPokemon.level (77), not Zoroark's default level (83)
      expect(results.zoroarkIllusion).toContain('SpA&nbsp;</small>229');

      expect(results.dudunsparceCosmetic).toContain('class="randbats-tooltip"');
      expect(results.dudunsparceCosmetic).toContain('Serene Grace');

      expect(results.nonRandom).toBe('<h2>Milotic</h2>');

      await ctx.close();
    } finally {
      if (browser) await browser.close();
      if (server) {
        server.closeAllConnections();
        if (server.listening) {
          await new Promise<void>(resolve => server!.close(() => resolve()));
        }
      }
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('renders full watched-side tooltips across active, bench, scrubbed, and switched views',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-persp-'));
      let server: http.Server | undefined;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        viewer.renderPage(tmpDir);
        const viewerHtml = fs.readFileSync(
          path.join(tmpDir, 'arena', 'viewer', 'index.html'),
          'utf8'
        );
        const randbatsJson = fs.readFileSync(
          path.join(tmpDir, 'arena', 'viewer', 'randbats', 'gen9randombattle.json'),
          'utf8'
        );
        server = http.createServer((req, res) => {
          const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
          if (pathname === '/arena/viewer/' || pathname === '/arena/viewer/index.html') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(viewerHtml);
            return;
          }
          if (pathname === '/arena/viewer/randbats/gen9randombattle.json') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(randbatsJson);
            return;
          }
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end('<!doctype html><html><body></body></html>');
        });
        const srv = server;
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(srv.address() as {port: number}).port}`;

        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 1280, height: 800}});
        const page = await ctx.newPage();

        await page.route('https://play.pokemonshowdown.com/**', async route => {
          const url = route.request().url();
          if (url.includes('/js/battle.js')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/javascript',
              body: `
                window.$ = el => [el];
                window.toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                const SPECIES = {
                  incineroar: {
                    exists: true, name: 'Incineroar', baseSpecies: 'Incineroar',
                    baseStats: {hp: 95, atk: 115, def: 90, spa: 80, spd: 90, spe: 60},
                    abilities: {'0': 'Blaze', H: 'Intimidate'},
                  },
                  charizard: {
                    exists: true, name: 'Charizard', baseSpecies: 'Charizard',
                    baseStats: {hp: 78, atk: 84, def: 78, spa: 109, spd: 85, spe: 100},
                    abilities: {'0': 'Blaze', H: 'Solar Power'},
                  },
                  charizardmegay: {
                    exists: true, name: 'Charizard-Mega-Y', baseSpecies: 'Charizard',
                    baseStats: {hp: 78, atk: 104, def: 78, spa: 159, spd: 115, spe: 100},
                    abilities: {'0': 'Drought'},
                  },
                  milotic: {
                    exists: true, name: 'Milotic', baseSpecies: 'Milotic',
                    baseStats: {hp: 95, atk: 60, def: 79, spa: 100, spd: 125, spe: 81},
                    abilities: {'0': 'Marvel Scale', '1': 'Competitive'},
                  },
                };
                const MOVES = {
                  flareblitz: {name: 'Flare Blitz', pp: 15},
                  partingshot: {name: 'Parting Shot', pp: 20},
                  fakeout: {name: 'Fake Out', pp: 10},
                  knockoff: {name: 'Knock Off', pp: 20},
                  hiddenpowerice: {name: 'Hidden Power Ice', pp: 15},
                  scald: {name: 'Scald', pp: 15},
                  recover: {name: 'Recover', pp: 5},
                  icebeam: {name: 'Ice Beam', pp: 10},
                  haze: {name: 'Haze', pp: 30},
                };
                window.BattleNatures = {
                  Timid: {plus: 'spe', minus: 'atk'},
                  Careful: {plus: 'spd', minus: 'spa'},
                };
                const dexObj = {
                  statNamesExceptHP: ['atk', 'def', 'spa', 'spd', 'spe'],
                  species: {get: n => SPECIES[window.toID(n)] || {
                    exists: false, name: String(n || ''), baseSpecies: String(n || ''),
                    baseStats: {hp: 80, atk: 80, def: 80, spa: 80, spd: 80, spe: 80},
                    abilities: {},
                  }},
                  moves: {get: m => MOVES[window.toID(m)] || {name: String(m || ''), pp: 10}},
                };
                dexObj.forGen = () => dexObj;
                window.Dex = dexObj;
                window.BattleTextParser = {
                  statShortName: s => ({
                    atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe',
                  })[s] || s,
                };
                window.BattleTooltips = function (b) { this.battle = b; };
                window.BattleTooltips.prototype.getPPUseText = function (row) {
                  return '&#8226; ' + row[0] + ' (' + row[1] + ' used)';
                };
                window.BattleTooltips.prototype.showPokemonTooltip = function (
                  clientPokemon, serverPokemon, isActive
                ) {
                  // Mirrors upstream PS battle-tooltips.ts:919 and :1069
                  if (clientPokemon && !this.battle.atQueueEnd) serverPokemon = null;
                  const parts = ['<h2>' + clientPokemon.speciesForme + '</h2>'];
                  if (serverPokemon) {
                    parts.push(
                      '<p class="hp">' + serverPokemon.hp + '/' + serverPokemon.maxhp + '</p>'
                    );
                    parts.push('<p class="ability">' + (serverPokemon.ability || '') + '</p>');
                    parts.push('<p class="item">' + (serverPokemon.item || '') + '</p>');
                    parts.push(
                      '<p class="stats">' +
                      serverPokemon.stats.spa + '/' + serverPokemon.stats.spe +
                      '</p>'
                    );
                  } else {
                    parts.push('<p class="range">Spe-range</p>');
                  }
                  if (serverPokemon && !isActive && serverPokemon.moves) {
                    parts.push(
                      '<p class="bench-moves">' + serverPokemon.moves.join(',') + '</p>'
                    );
                  } else if (clientPokemon && clientPokemon.moveTrack.length) {
                    parts.push(
                      '<p class="track-moves">' +
                      clientPokemon.moveTrack.map(r => r[0]).join(',') +
                      '</p>'
                    );
                  }
                  return parts.join('');
                };
                window.BattleSound = { setMute() {} };
                window.Battle = class {
                  constructor(opts) {
                    this.stepQueue = opts.log.slice();
                    this.paused = Boolean(opts.paused);
                    this.started = true;
                    this.ended = false;
                    this.atQueueEnd = false;
                    this.seeking = null;
                    this.turn = 3;
                    this.gen = 9;
                    this.tier = '[Gen 9] Random Battle';
                    this.gameType = 'singles';
                    this.dex = dexObj;
                    this.p1 = {sideid: 'p1', n: 0};
                    this.p2 = {sideid: 'p2', n: 1};
                    this.mySide = this.p1;
                    this.myPokemon = null;
                    this.scene = { updateAcceleration() {} };
                    window.__stubBattle = this;
                  }
                  parseDetails(name, ident, details, out) {
                    const parts = String(details || '').split(',').map(s => s.trim());
                    out.name = name || parts[0];
                    out.speciesForme = parts[0] || '';
                    const lvl = parts.find(p => p.startsWith('L'));
                    out.level = lvl ? Number(lvl.slice(1)) : 100;
                    return out;
                  }
                  parseHealth(cond, out) {
                    const [hpStr, maxStr] = String(cond || '').split('/');
                    out.hp = Number(hpStr) || 0;
                    out.maxhp = Number(maxStr) || 0;
                    return out;
                  }
                  subscribe() {}
                  setViewpoint(side) { this.mySide = side === 'p2' ? this.p2 : this.p1; }
                  reset() { this.myPokemon = null; }
                  seekBy() { this.reset(); }
                  seekTurn() { this.reset(); }
                  setMute() {}
                  add() {}
                  pause() {}
                  play() {}
                  destroy() {}
                };
              `,
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: url.includes('.css') ? 'text/css' : 'application/javascript',
            body: '',
          });
        });

        await page.goto(`${baseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
        await page.evaluate(() => new Promise<void>((resolve, reject) => {
          const iframe = document.createElement('iframe');
          iframe.id = 'persp-viewer';
          iframe.src = '/arena/viewer/';
          iframe.setAttribute('sandbox', 'allow-scripts');
          document.body.appendChild(iframe);
          const timer = setTimeout(() => reject(new Error('Perspective viewer timed out')), 8000);
          const onMsg = (ev: MessageEvent) => {
            if (ev.source !== iframe.contentWindow) return;
            const data = ev.data as {type?: string; format?: string};
            if (data?.type === 'ready') {
              iframe.contentWindow!.postMessage({
                type: 'load',
                lines: [
                  '|gametype|singles',
                  '|gen|9',
                  '|tier|[Gen 9] Random Battle',
                  '|start',
                  '|turn|3',
                ],
                p1Pokemon: [
                  {
                    ident: 'p1: Incineroar',
                    details: 'Incineroar, L50, M',
                    condition: '47/202',
                    stats: {atk: 139, def: 120, spa: 90, spd: 136, spe: 86},
                    moves: ['flareblitz', 'partingshot', 'fakeout', 'hiddenpowerice'],
                    baseAbility: 'intimidate',
                    ability: 'intimidate',
                    item: 'sitrusberry',
                  },
                  {
                    ident: 'p1: Charizard',
                    details: 'Charizard, L100, M',
                    condition: '297/297',
                    stats: {atk: 183, def: 192, spa: 317, spd: 206, spe: 328},
                    moves: ['flareblitz', 'knockoff'],
                    baseAbility: 'blaze',
                    ability: 'blaze',
                    item: 'charizarditey',
                    evs: {spa: 252, spe: 252},
                    ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
                    nature: 'Timid',
                  },
                ],
                p2Pokemon: [
                  {
                    ident: 'p2: Milotic',
                    details: 'Milotic, L83, F',
                    condition: '293/293',
                    stats: {atk: 147, def: 179, spa: 214, spd: 256, spe: 182},
                    moves: ['scald', 'recover', 'icebeam', 'haze'],
                    baseAbility: 'competitive',
                    ability: 'competitive',
                    item: 'leftovers',
                  },
                ],
                live: true,
                side: 'p1',
              }, '*');
            } else if (data?.type === 'randbats' && data.format === 'gen9randombattle') {
              fetch('/arena/viewer/randbats/' + data.format + '.json')
                .then(r => r.json())
                .then(payload => {
                  iframe.contentWindow!.postMessage(
                    {type: 'randbats', format: data.format, data: payload},
                    '*'
                  );
                  // Simulate live append where Incineroar's Sitrus Berry was eaten later.
                  iframe.contentWindow!.postMessage({
                    type: 'append',
                    lines: ['|turn|4'],
                    p1Pokemon: [
                      {
                        ident: 'p1: Incineroar',
                        details: 'Incineroar, L50, M',
                        condition: '100/202',
                        stats: {atk: 139, def: 120, spa: 90, spd: 136, spe: 86},
                        moves: ['flareblitz', 'partingshot', 'fakeout', 'hiddenpowerice'],
                        baseAbility: 'intimidate',
                        ability: 'intimidate',
                        item: '',
                      },
                      {
                        ident: 'p1: Charizard',
                        details: 'Charizard, L100, M',
                        condition: '297/297',
                        stats: {atk: 183, def: 192, spa: 317, spd: 206, spe: 328},
                        moves: ['flareblitz', 'knockoff'],
                        baseAbility: 'blaze',
                        ability: 'blaze',
                        item: 'charizarditey',
                        evs: {spa: 252, spe: 252},
                        ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
                        nature: 'Timid',
                      },
                    ],
                  }, '*');
                  window.removeEventListener('message', onMsg);
                  clearTimeout(timer);
                  resolve();
                })
                .catch(reject);
            }
          };
          window.addEventListener('message', onMsg);
        }));

        const frameHandle = await page.locator('#persp-viewer').elementHandle();
        const frame = (await frameHandle.contentFrame())!;
        await frame.waitForFunction(() => {
          const w = window as unknown as {
            BattleTooltips: new (b: unknown) => {
              showPokemonTooltip: (c: unknown, s?: unknown, a?: boolean) => string;
            };
            __stubBattle: {p2: unknown};
          };
          const html = new w.BattleTooltips(w.__stubBattle).showPokemonTooltip(
            {
              speciesForme: 'Milotic',
              level: 83,
              side: w.__stubBattle.p2,
              volatiles: {},
              moveTrack: [],
            },
            null,
            true
          );
          return html.includes('randbats-tooltip');
        });

        const res = await frame.evaluate(() => {
          const w = window as unknown as {
            BattleTooltips: new (b: unknown) => {
              showPokemonTooltip: (c: unknown, s?: unknown, a?: boolean) => string;
            };
            __stubBattle: {
              p1: unknown;
              p2: unknown;
              atQueueEnd: boolean;
              myPokemon: unknown[] | null;
            };
          };
          const b = w.__stubBattle;
          const tooltips = new w.BattleTooltips(b);

          // 1. Active P1 while atQueueEnd=false (mid-animation/scrubbed before berry eaten):
          //    keeps exact turn HP (47/202), remembered initial item, exact stats, and all 4 moves.
          b.atQueueEnd = false;
          const p1ActiveScrubbed = tooltips.showPokemonTooltip(
            {
              ident: 'p1: Incineroar',
              details: 'Incineroar, L50, M',
              speciesForme: 'Incineroar',
              level: 50,
              hp: 47,
              maxhp: 202,
              side: b.p1,
              volatiles: {},
              moveTrack: [['Flare Blitz', 1], ['Hidden Power', 2]],
            },
            null,
            true
          );

          // 2. Active P1 after berry was eaten (prevItem set): item cleared, no spoiler.
          const p1ActiveAfterEat = tooltips.showPokemonTooltip(
            {
              ident: 'p1: Incineroar',
              details: 'Incineroar, L50, M',
              speciesForme: 'Incineroar',
              level: 50,
              hp: 100,
              maxhp: 202,
              item: '',
              prevItem: 'Sitrus Berry',
              side: b.p1,
              volatiles: {},
              moveTrack: [],
            },
            null,
            true
          );

          // 3. Unswitched sidebar/bench P1 mon (ident='', hp=1000, maxhp=1000): uses real maxhp.
          const p1BenchUnswitched = tooltips.showPokemonTooltip(
            {
              ident: '',
              details: 'Charizard, L100, M',
              speciesForme: 'Charizard',
              level: 100,
              hp: 1000,
              maxhp: 1000,
              side: b.p1,
              volatiles: {},
              moveTrack: [],
            },
            undefined,
            false
          );

          // 4. Forme change (Mega Charizard Y): recomputes SpA (417) and Drought ability.
          const p1MegaForme = tooltips.showPokemonTooltip(
            {
              ident: 'p1: Charizard',
              details: 'Charizard-Mega-Y, L100, M',
              speciesForme: 'Charizard-Mega-Y',
              level: 100,
              hp: 250,
              maxhp: 297,
              side: b.p1,
              volatiles: {},
              moveTrack: [],
            },
            null,
            true
          );

          // 5. Opponent (P2 Milotic) while watching P1: partial info + randbats roles.
          const p2AsOpponent = tooltips.showPokemonTooltip(
            {
              ident: 'p2: Milotic',
              details: 'Milotic, L83, F',
              speciesForme: 'Milotic',
              level: 83,
              hp: 100,
              maxhp: 100,
              side: b.p2,
              volatiles: {},
              moveTrack: [],
            },
            null,
            true
          );

          // 6. Clicking previous preserves battle.myPokemon after reset().
          (document.querySelector('button[data-action="previous"]') as HTMLButtonElement).click();
          const myPokemonAfterSeek = Array.isArray(b.myPokemon) ? b.myPokemon.length : 0;

          // 7. Switch sides to P2: now P2 Milotic has full exact set and NO randbats roles,
          //    while P1 Incineroar drops to opponent-only partial view.
          (document.querySelector('button[data-action="switch"]') as HTMLButtonElement).click();
          const p2AsOwnSide = tooltips.showPokemonTooltip(
            {
              ident: 'p2: Milotic',
              details: 'Milotic, L83, F',
              speciesForme: 'Milotic',
              level: 83,
              hp: 293,
              maxhp: 293,
              side: b.p2,
              volatiles: {},
              moveTrack: [['Scald', 1]],
            },
            null,
            true
          );
          const p1AsOpponent = tooltips.showPokemonTooltip(
            {
              ident: 'p1: Incineroar',
              details: 'Incineroar, L50, M',
              speciesForme: 'Incineroar',
              level: 50,
              hp: 23,
              maxhp: 100,
              side: b.p1,
              volatiles: {},
              moveTrack: [['Flare Blitz', 1]],
            },
            null,
            true
          );

          return {
            p1ActiveScrubbed,
            p1ActiveAfterEat,
            p1BenchUnswitched,
            p1MegaForme,
            p2AsOpponent,
            myPokemonAfterSeek,
            p2AsOwnSide,
            p1AsOpponent,
          };
        });

        // P1 active mid-animation/scrubbed: full HP, remembered item, exact stats, all 4 moves + PP
        expect(res.p1ActiveScrubbed).toContain('<p class="hp">47/202</p>');
        expect(res.p1ActiveScrubbed).toContain('<p class="item">sitrusberry</p>');
        expect(res.p1ActiveScrubbed).toContain('<p class="stats">90/86</p>');
        expect(res.p1ActiveScrubbed).toContain('Flare Blitz (1 used)');
        expect(res.p1ActiveScrubbed).toContain('Parting Shot');
        expect(res.p1ActiveScrubbed).toContain('Fake Out');
        expect(res.p1ActiveScrubbed).toContain('Hidden Power Ice (2 used)');
        expect(res.p1ActiveScrubbed).not.toContain('class="randbats-tooltip"');

        // P1 after berry consumed: item is empty rather than re-showing initial item
        expect(res.p1ActiveAfterEat).toContain('<p class="item"></p>');

        // P1 unswitched bench: real max HP (297/297, never 1000/1000), item, stats, bench moves
        expect(res.p1BenchUnswitched).toContain('<p class="hp">297/297</p>');
        expect(res.p1BenchUnswitched).toContain('<p class="item">charizarditey</p>');
        expect(res.p1BenchUnswitched).toContain('<p class="stats">317/328</p>');
        expect(res.p1BenchUnswitched).toContain('<p class="bench-moves">flareblitz,knockoff</p>');

        // P1 Mega Charizard Y: recomputes SpA (417) and single-ability Drought
        expect(res.p1MegaForme).toContain('<p class="ability">Drought</p>');
        expect(res.p1MegaForme).toContain('<p class="stats">417/328</p>');

        // Opponent P2 while watching P1: partial range + randbats roles
        expect(res.p2AsOpponent).toContain('<p class="range">Spe-range</p>');
        expect(res.p2AsOpponent).toContain('class="randbats-tooltip"');

        // Seek preserves myPokemon
        expect(res.myPokemonAfterSeek).toBe(2);

        // After switching sides to P2: P2 gets full details and no randbats roles, P1 gets range
        expect(res.p2AsOwnSide).toContain('<p class="hp">293/293</p>');
        expect(res.p2AsOwnSide).toContain('<p class="item">leftovers</p>');
        expect(res.p2AsOwnSide).toContain('Scald (1 used)');
        expect(res.p2AsOwnSide).toContain('Recover');
        expect(res.p2AsOwnSide).toContain('Ice Beam');
        expect(res.p2AsOwnSide).toContain('Haze');
        expect(res.p2AsOwnSide).not.toContain('class="randbats-tooltip"');
        expect(res.p1AsOpponent).toContain('<p class="range">Spe-range</p>');
        expect(res.p1AsOpponent).not.toContain('Parting Shot');

        await ctx.close();
      } finally {
        if (browser) await browser.close();
        if (server) {
          server.closeAllConnections();
          if (server.listening) {
            await new Promise<void>(resolve => server!.close(() => resolve()));
          }
        }
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }, 30_000);

  test('renders disambiguated versions on profile self-matches across #ver-select', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-self-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds);
      db.syncProjectsFromYaml(
        '- name: 0 ERROR\n  active: 2026\n  arena: {owners: {scheibo: pre.10544}}\n',
        path.join(tmpDir, 'avatars'),
        nowSeconds
      );
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      const zeroAgent = db.getAgentBySlug('0-error')!;
      db.setAgentLadders('0-error', ['rby'], nowSeconds);
      const v10 = db.createSubmission({
        agentId: zeroAgent.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-100.tar.zst',
        sha256: '1'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: nowSeconds,
      });
      db.applySubmissionStatus({versionId: v10.id, smokeStatus: 'passed', now: nowSeconds + 1});
      db.db.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(nowSeconds + 2, v10.id);
      const v11 = db.createSubmission({
        agentId: zeroAgent.id,
        version: '1.1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-110.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: nowSeconds + 15 * 86400,
      });
      db.applySubmissionStatus({
        versionId: v11.id,
        smokeStatus: 'passed',
        now: nowSeconds + 15 * 86400 + 1,
      });
      db.recordCompletedMatch({
        match: {
          id: 'gen1ou-self-e2e-001',
          ladderId: 'gen1ou20261109',
          p1VersionId: v11.id,
          p2VersionId: v10.id,
          seed: '5,6,7,8',
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 25,
          game2Turns: 27,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 400,
          p1Game2PeakRam: 405,
          p2Game1PeakRam: 390,
          p2Game2PeakRam: 395,
          p1Game1BankSeconds: 120,
          p1Game2BankSeconds: 118,
          p2Game1BankSeconds: 115,
          p2Game2BankSeconds: 112,
          p1Game1MeanTurnMillis: 150,
          p1Game2MeanTurnMillis: 145,
          p2Game1MeanTurnMillis: 160,
          p2Game2MeanTurnMillis: 155,
          completedAt: nowSeconds + 15 * 86400 + 20,
        },
      });

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds + 15 * 86400 + 30,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds + 15 * 86400 + 30,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 800, height: 600}});
        const page = await ctx.newPage();
        await page.goto(`${baseUrl}/projects/0-error/`, {waitUntil: 'domcontentloaded'});
        const readSelfDetailHtml = async () => page.locator(
          '#matches .profile-pane:not(.hide) tr[data-detail-for="gen1ou-self-e2e-001"]'
        ).innerHTML();
        const ssrSelfDetail = await readSelfDetailHtml();
        expect(ssrSelfDetail).not.toContain('(P1)');
        expect(ssrSelfDetail).not.toContain('(P2)');
        expect(ssrSelfDetail).toContain(
          '<span class="yes">0 ERROR</span> <code class="muted">1.1.0</code> won'
        );
        expect(ssrSelfDetail).toContain(
          '<span class="no">0 ERROR</span> <code class="muted">1.0.0</code> won'
        );
        expect(ssrSelfDetail).toContain(
          '<span>P1 <strong>0 ERROR</strong> <code class="muted">1.1.0</code></span>'
        );
        expect(ssrSelfDetail).toContain(
          '<span>P2 0 ERROR <code class="muted">1.0.0</code></span>'
        );
        expect(ssrSelfDetail).toContain(
          '<span>P1 <strong>0 ERROR</strong> <code class="muted">1.0.0</code></span>'
        );
        expect(ssrSelfDetail).toContain(
          '<span>P2 0 ERROR <code class="muted">1.1.0</code></span>'
        );

        await page.selectOption('#ver-select', '1.0.0');
        await page.waitForFunction(() => {
          const detail = document.querySelector(
            '#matches .profile-pane:not(.hide) tr[data-detail-for="gen1ou-self-e2e-001"]'
          );
          const summary = detail?.previousElementSibling;
          return Boolean(summary?.textContent?.includes('1.0.0') &&
            summary.querySelector('td:nth-child(2)')?.textContent?.includes('1.0.0'));
        }, {timeout: 5000});
        const filteredSelfDetail = await readSelfDetailHtml();
        expect(filteredSelfDetail).not.toContain('(P1)');
        expect(filteredSelfDetail).not.toContain('(P2)');
        expect(filteredSelfDetail).toContain(
          '<span class="no">0 ERROR</span> <code class="muted">1.1.0</code> won'
        );
        expect(filteredSelfDetail).toContain(
          '<span class="yes">0 ERROR</span> <code class="muted">1.0.0</code> won'
        );
        expect(filteredSelfDetail).toContain(
          '<span>P1 <strong>0 ERROR</strong> <code class="muted">1.1.0</code></span>'
        );
        expect(filteredSelfDetail).toContain(
          '<span>P2 0 ERROR <code class="muted">1.0.0</code></span>'
        );
        expect(filteredSelfDetail).toContain(
          '<span>P1 <strong>0 ERROR</strong> <code class="muted">1.0.0</code></span>'
        );
        expect(filteredSelfDetail).toContain(
          '<span>P2 0 ERROR <code class="muted">1.1.0</code></span>'
        );
        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('win probability chart displays turn and win% tooltip on hover', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-winchart-hover-'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds);
      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      arenaHandle.setLiveState({
        stale: false,
        updatedAt: nowSeconds,
        live: {
          heartbeatSeq: 12,
          matchId: 'gen9vgc-0000042',
          ladderId: 'gen9vgc20261109',
          slot: 'vgc',
          format: 'gen9vgc2026regi',
          game: 1,
          turn: 5,
          activeSlot: 'p1',
          turnStartedAt: nowSeconds - 2,
          turnBudgetSeconds: 60,
          incrementSeconds: 5,
          coarseTelemetry: true,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 110,
            lastTurnMillis: 120,
            meanTurnMillis: 115,
            ram: 512,
            info: {win: 0.64},
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 105,
            lastTurnMillis: 140,
            meanTurnMillis: 130,
            ram: 480,
            info: {win: 0.39},
          },
          winHistory: [
            {turn: 1, p1: 0.52, p2: 0.48},
            {turn: 2, p1: 0.49, p2: 0.53},
            {turn: 3, p1: 0.61, p2: 0.41},
            {turn: 4, p1: 0.58, p2: 0.44},
            {turn: 5, p1: 0.64, p2: 0.39},
          ],
        },
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 800, height: 600}});
        const page = await ctx.newPage();
        await page.goto(`${baseUrl}/arena/battles/`, {waitUntil: 'domcontentloaded'});

        const tip = page.locator('#live-panel .ai-chart-tip');
        const hoverGroup = page.locator('#live-panel .ai-chart-hover');
        expect(await tip.evaluate(el => el.classList.contains('hide'))).toBe(true);
        expect(await hoverGroup.getAttribute('visibility')).toBe('hidden');

        // Hover Turn 2 in the middle-left of the chart.
        await page.locator('#live-panel .ai-chart-hit[data-turn="2"]').hover();
        expect(await tip.evaluate(el => el.classList.contains('hide'))).toBe(false);
        expect(await tip.textContent()).toContain('Turn 2');
        expect(await tip.textContent()).toContain('P1 49%');
        expect(await tip.textContent()).toContain('P2 53%');
        expect(await hoverGroup.getAttribute('visibility')).toBe('visible');

        // Hover Turn 5 on the far right: tooltip must flip/clamp inside `.ai-chart-plot`.
        await page.locator('#live-panel .ai-chart-hit[data-turn="5"]').hover();
        expect(await tip.textContent()).toContain('Turn 5');
        expect(await tip.textContent()).toContain('P1 64%');
        expect(await tip.textContent()).toContain('P2 39%');
        const bounds = await page.locator('#live-panel .ai-chart-plot').evaluate(plot => {
          const tipEl = plot.querySelector('.ai-chart-tip')!;
          const p = plot.getBoundingClientRect();
          const t = tipEl.getBoundingClientRect();
          return {plotLeft: p.left, plotRight: p.right, tipLeft: t.left, tipRight: t.right};
        });
        expect(bounds.tipLeft).toBeGreaterThanOrEqual(bounds.plotLeft - 0.5);
        expect(bounds.tipRight).toBeLessThanOrEqual(bounds.plotRight + 0.5);

        // Moving pointer away hides tooltip and crosshair.
        await page.locator('h1').hover();
        expect(await tip.evaluate(el => el.classList.contains('hide'))).toBe(true);
        expect(await hoverGroup.getAttribute('visibility')).toBe('hidden');
        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('/admin SSE preserves confirmations, checkbox states, and clamped pages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-admin-sse-e2e-'));
    const db = new Database(path.join(tmpDir, 'arena.sqlite'));
    try {
      const now = Math.floor(Date.now() / 1000);
      db.syncLadders(undefined, now - 3600);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const currentLadders = db.getCurrentLadders();
      const firstLadder = currentLadders[0];
      const secondLadder = currentLadders[1];

      const yamlLines = [
        '- name: Alpha',
        '  active: 2026',
        '  arena:',
        '    owners:',
        '      scheibo: scheibo.513513',
        '- name: Bravo',
        '  active: 2026',
        '  arena:',
        '    owners:',
        '      pmariglia: pmariglia.535629',
      ];
      for (let i = 1; i <= 24; i++) {
        const suffix = String(i).padStart(2, '0');
        yamlLines.push(
          `- name: Zed ${suffix}`,
          '  active: 2026',
          '  arena:',
          '    owners:',
          `      dev${suffix}: dev${suffix}.${100000 + i}`
        );
      }
      db.syncProjectsFromYaml(yamlLines.join('\n'), undefined, now - 1000);

      const alpha = db.getAgentBySlug('alpha')!;
      const bravo = db.getAgentBySlug('bravo')!;
      db.setAgentLadders('alpha', [firstLadder.slot, secondLadder.slot], now - 900);
      const v0 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [secondLadder.id],
        now: now - 800,
      });
      db.applySubmissionStatus({versionId: v0.id, smokeStatus: 'passed', now: now - 700});
      db.db.prepare("UPDATE agents SET status = 'disabled' WHERE id = ?").run(bravo.id);

      const authInstance = new auth.Auth({config: E2E_AUTH, db});
      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        auth: authInstance,
        publicDir: tmpDir,
        arenaSecret: E2E_ARENA_SECRET,
      });
      const adminHandle = admin.register(app, {
        db,
        auth: authInstance,
        arena: arenaHandle,
        publicDir: tmpDir,
      });

      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

      // Start a live battle on the second ladder, leaving the first ladder non-live above it.
      arenaHandle.setLiveState({
        stale: false,
        updatedAt: now,
        live: {
          heartbeatSeq: 3,
          matchId: 'live-2nd-ladder-1',
          ladderId: secondLadder.id,
          slot: secondLadder.slot,
          format: secondLadder.format,
          game: 1,
          phase: 'battle',
          turn: 4,
          activeSlot: 'p1',
          startedAt: now - 10,
          turnStartedAt: now - 2,
          turnBudgetSeconds: 150,
          incrementSeconds: 15,
          p1: {
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            bankSeconds: 145,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 512,
          },
          p2: {
            slug: 'bravo',
            name: 'Bravo',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 100,
            meanTurnMillis: 100,
            ram: 512,
          },
        },
      });

      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 1200, height: 900}});
        const token = auth.signToken(
          {github: {id: 1001, login: 'scheibo'}, exp: now + 3600},
          E2E_AUTH.sessionSecret
        );
        await ctx.addCookies([{
          name: auth.SESSION_COOKIE,
          value: encodeURIComponent(token),
          url: baseUrl,
        }]);

        const page = await ctx.newPage();
        page.setDefaultTimeout(4000);
        const pageRes = await page.goto(`${baseUrl}/admin/`, {waitUntil: 'domcontentloaded'});
        expect(pageRes?.status()).toBe(200);
        const deadline = Date.now() + 3000;
        while (adminHandle.getAdminStreamCount() === 0 && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(adminHandle.getAdminStreamCount()).toBe(1);

        // 1. Expand non-live first ladder AND live second ladder below it: timers keep ticking.
        await page.locator(`tr[data-ladder-id="${firstLadder.id}"] .row-toggle`).click();
        await page.locator(`tr[data-ladder-id="${secondLadder.id}"] .row-toggle`).click();
        const hbSelector = `tr[data-ladder-detail="${secondLadder.id}"] #hb-age`;
        const hbBefore = await page.locator(hbSelector).textContent();
        await page.waitForFunction(
          ({sel, prev}) => {
            const el = document.querySelector(sel);
            return Boolean(el && el.textContent !== prev);
          },
          {sel: hbSelector, prev: hbBefore},
          {timeout: 4000}
        );

        // 2. Open Alpha detail -> Quarantine confirmation dialog + type a reason.
        await page.locator('tr[data-agent-row="alpha"] .row-toggle').click();
        await page.locator(
          'tr[data-detail-for="alpha"] button[data-action="quarantine"]'
        ).first().click();
        const confirmDialog = page.locator('#admin-confirm-dialog');
        await confirmDialog.waitFor({state: 'visible'});
        const reasonInput = page.locator('#admin-confirm-reason');
        await reasonInput.fill('hold-open');

        // Re-enable Bravo in DB and push a live `projects` SSE event.
        db.db.prepare("UPDATE agents SET status = 'qualified' WHERE id = ?").run(bravo.id);
        adminHandle.notifyProjects(true);

        // Bravo's checkbox must become enabled AND its parent label must lose `disabled`.
        await page.waitForFunction(() => {
          const cb = document.querySelector<HTMLInputElement>(
            'tr[data-agent-row="bravo"] input.ladder-toggle[data-slot="rby"]'
          );
          return Boolean(cb && !cb.disabled && !cb.parentElement?.classList.contains('disabled'));
        }, undefined, {timeout: 4000});

        // Alpha's open Quarantine dialog and typed reason must survive the SSE refresh.
        expect(await confirmDialog.isVisible()).toBe(true);
        expect(await reasonInput.inputValue()).toBe('hold-open');
        await page.locator('#admin-confirm-cancel').click();
        await confirmDialog.waitFor({state: 'hidden'});

        // 3. Navigate to Page 2, then shrink total rows from 26 -> 25 and push SSE refresh:
        // pager must clamp to Page 1 and re-fetch Page 1 instead of showing an empty table.
        await page.locator('#projects-pager-next').click();
        await page.waitForFunction(
          () => document.querySelectorAll('#projects-tbody tr[data-agent-row]').length === 1,
          undefined,
          {timeout: 4000}
        );

        const lastAgent = db.getAgentBySlug('zed-24')!;
        db.db.prepare('DELETE FROM agents WHERE id = ?').run(lastAgent.id);
        adminHandle.notifyProjects(true);

        await page.waitForFunction(
          () => document.querySelectorAll('#projects-tbody tr[data-agent-row]').length === 25,
          undefined,
          {timeout: 4000}
        );
        expect(await page.locator('#projects-pager').evaluate(
          el => el.classList.contains('hide')
        )).toBe(true);

        await ctx.close();
      } finally {
        await browser?.close();
        adminHandle.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('/admin requires typed confirmation for per-ladder refund and smoke-limit toggle',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-admin-confirm-e2e-'));
      const db = new Database(path.join(tmpDir, 'arena.sqlite'));
      try {
        const now = Math.floor(Date.now() / 1000);
        db.syncLadders(undefined, now - 3600);
        db.db.prepare("UPDATE ladders SET status = 'active'").run();
        const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
        const adv = db.getCurrentLadders().find(l => l.slot === 'adv')!;

        db.syncProjectsFromYaml(
          '- name: Alpha\n' +
          '  active: 2026\n' +
          '  arena:\n' +
          '    owners:\n' +
          '      scheibo: scheibo.513513\n',
          undefined,
          now - 1000
        );
        const alpha = db.getAgentBySlug('alpha')!;
        db.setAgentLadders('alpha', ['rby', 'adv'], now - 900);
        const v1 = db.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
          sha256: 'a'.repeat(64),
          ladderIds: [rby.id, adv.id],
          now: now - 800,
        });
        db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now - 700});

        const authInstance = new auth.Auth({config: E2E_AUTH, db});
        const app = polka();
        const arenaHandle = arena.register(app, {
          db,
          auth: authInstance,
          publicDir: tmpDir,
          arenaSecret: E2E_ARENA_SECRET,
        });
        const adminHandle = admin.register(app, {
          db,
          auth: authInstance,
          arena: arenaHandle,
          publicDir: tmpDir,
        });

        const server = http.createServer((req, res) => {
          void app.handler(req as polka.Request, res);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

        let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
        try {
          browser = await chromium.launch({args: ['--disable-gpu']});
          const ctx = await browser.newContext({viewport: {width: 1200, height: 900}});
          const token = auth.signToken(
            {github: {id: 1001, login: 'scheibo'}, exp: now + 3600},
            E2E_AUTH.sessionSecret
          );
          await ctx.addCookies([{
            name: auth.SESSION_COOKIE,
            value: encodeURIComponent(token),
            url: baseUrl,
          }]);

          const page = await ctx.newPage();
          page.setDefaultTimeout(4000);
          await page.goto(`${baseUrl}/admin/`, {waitUntil: 'domcontentloaded'});

          const dialog = page.locator('#admin-confirm-dialog');
          const reasonField = page.locator('#admin-confirm-reason-field');
          const input = page.locator('#admin-confirm-input');
          const submit = page.locator('#admin-confirm-submit');

          // 1. Toggle Limited -> Unlimited requires typing the project name.
          await page.locator('tr[data-agent-row="alpha"] button[data-action="smoke-limit"]')
            .click();
          await dialog.waitFor({state: 'visible'});
          expect(await reasonField.isVisible()).toBe(false);
          // Clicking inside the dialog's inner padding must not dismiss it.
          await dialog.click({position: {x: 6, y: 6}});
          expect(await dialog.isVisible()).toBe(true);
          expect(await submit.isDisabled()).toBe(true);
          await input.fill('Wrong');
          expect(await submit.isDisabled()).toBe(true);
          await input.fill('alpha');
          expect(await submit.isDisabled()).toBe(false);
          await submit.click();
          await dialog.waitFor({state: 'hidden'});
          await page.waitForFunction(() => {
            const btn = document.querySelector(
              'tr[data-agent-row="alpha"] button[data-action="smoke-limit"]'
            );
            return btn?.textContent === 'Unlimited';
          }, undefined, {timeout: 4000});
          expect(db.getAgentBySlug('alpha')?.unlimitedSmokeTests).toBe(true);

          // 2. Refund cooldown requires typing one of the active cooldown ladders (ADV vs RBY).
          await page.locator('tr[data-agent-row="alpha"] button[data-action="refund"]').click();
          await dialog.waitFor({state: 'visible'});
          expect(await reasonField.isVisible()).toBe(false);
          expect(await submit.isDisabled()).toBe(true);
          await input.fill('Alpha');
          expect(await submit.isDisabled()).toBe(true);
          await input.fill('VGC');
          expect(await submit.isDisabled()).toBe(true);
          await input.fill('adv');
          expect(await submit.isDisabled()).toBe(false);
          await Promise.all([
            page.waitForNavigation({waitUntil: 'domcontentloaded'}),
            submit.click(),
          ]);

          const after = db.evaluateLadderEligibility(alpha.id, Math.floor(Date.now() / 1000));
          const bySlot = new Map(after.ladders.map(l => [l.slot, l]));
          expect(bySlot.get('adv')?.nextEligibleAt).toBeUndefined();
          expect(bySlot.get('rby')?.nextEligibleAt).toBeDefined();

          // 3. Quarantine uses the same dialog with an optional reason field.
          await page.locator('tr[data-agent-row="alpha"] .row-toggle').click();
          await page.locator(
            'tr[data-detail-for="alpha"] button[data-action="quarantine"]'
          ).first().click();
          await dialog.waitFor({state: 'visible'});
          expect(await reasonField.isVisible()).toBe(true);
          expect(await submit.isDisabled()).toBe(true);
          await page.locator('#admin-confirm-reason').fill('Repeated protocol timeouts');
          await input.fill('Alpha');
          expect(await submit.isDisabled()).toBe(false);
          await Promise.all([
            page.waitForNavigation({waitUntil: 'domcontentloaded'}),
            submit.click(),
          ]);
          const ver = db.getVersionsForAgent(alpha.id).find(v => v.version === '1.0.0');
          expect(ver?.smokeStatus).toBe('quarantined');
          expect(ver?.smokeError).toBe('Repeated protocol timeouts');

          await ctx.close();
        } finally {
          await browser?.close();
          adminHandle.close();
          arenaHandle.close();
          server.closeAllConnections();
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      } finally {
        db.close();
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }, 30_000);

  test('persists Active/Best/All filter in localStorage and filters ladder Stats', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-ladder-ver-filter-'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds);
      db.syncProjectsFromYaml(
        '- name: 0 ERROR\n  active: 2026\n  arena: {owners: {scheibo: pre.10544}}\n' +
        '- name: Foul Play\n  active: 2026\n  arena: {owners: {pmariglia: pmariglia.12345}}\n',
        path.join(tmpDir, 'avatars'),
        nowSeconds
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      const adv = db.getActiveLadderBySlot('adv')!;
      const sv = db.getActiveLadderBySlot('sv')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, adv.id);
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run(sv.id);

      const alpha = db.getAgentBySlug('0-error')!;
      const beta = db.getAgentBySlug('foul-play')!;
      db.setAgentLadders('0-error', ['rby', 'adv', 'sv'], nowSeconds);
      db.setAgentLadders('foul-play', ['rby', 'adv', 'sv'], nowSeconds);
      const submitAndPass = (
        agentId: number,
        version: string,
        ladderIds: string[],
        ts: number
      ) => {
        const sub = db.createSubmission({
          agentId,
          version,
          package: 'oci',
          url: `ghcr.io/pkmn-ai/test:${agentId}-${version}`,
          sha256: version.replace(/\./g, '').padEnd(64, 'a'),
          ladderIds,
          now: ts,
        });
        db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: ts + 5});
        return sub.id;
      };

      const a1 = submitAndPass(alpha.id, '1.0.0', [rby.id, adv.id, sv.id], nowSeconds);
      const b1 = submitAndPass(beta.id, '1.0.0', [rby.id, adv.id, sv.id], nowSeconds);
      db.db.prepare(
        'UPDATE ladder_entries SET matches = 25, elo = 1650, se = 25, ' +
        'ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
      ).run(nowSeconds + 10, rby.id, a1);
      const a09 = submitAndPass(alpha.id, '0.9.0', [rby.id], nowSeconds + 15 * 86400);
      db.db.prepare(
        "UPDATE ladder_entries SET role = 'retired', retired_at = ?, matches = 25, elo = 1480, " +
        'se = 25 WHERE ladder_id = ? AND version_id = ?'
      ).run(nowSeconds + 15 * 86400 + 20, rby.id, a09);
      const a15 = submitAndPass(alpha.id, '1.5.0', [rby.id], nowSeconds + 30 * 86400);
      db.db.prepare(
        'UPDATE ladder_entries SET matches = 25, elo = 1560, se = 25, ' +
        'ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
      ).run(nowSeconds + 30 * 86400 + 10, rby.id, a15);

      const record = (
        id: string,
        ladderId: string,
        p1VersionId: number,
        p2VersionId: number,
        g1: 'W' | 'L',
        g2: 'W' | 'L'
      ) => {
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId,
            p2VersionId,
            seed: '1,2,3,4',
            game1Outcome: g1,
            game2Outcome: g2,
            category: `${g1}${g2}`,
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 400,
            p1Game2PeakRam: 400,
            p2Game1PeakRam: 400,
            p2Game2PeakRam: 400,
            p1Game1BankSeconds: 120,
            p1Game2BankSeconds: 120,
            p2Game1BankSeconds: 120,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 50,
            p1Game2MeanTurnMillis: 50,
            p2Game1MeanTurnMillis: 60,
            p2Game2MeanTurnMillis: 60,
            completedAt: nowSeconds + 30 * 86400 + 30,
          },
        });
      };
      record('rby-m1', rby.id, a1, b1, 'W', 'W');
      record('rby-m2', rby.id, a15, b1, 'L', 'L');
      record('rby-m3', rby.id, a09, b1, 'W', 'L');
      record('adv-m1', adv.id, a1, b1, 'W', 'L');

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds + 30 * 86400 + 60,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds + 30 * 86400 + 60,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const page = await ctx.newPage();
        await page.goto(`${baseUrl}/arena/ladders/rby/`, {waitUntil: 'domcontentloaded'});
        expect(await page.evaluate(() => (
          getComputedStyle(document.querySelector('#ladder-stats .mm-summary-meta')!).display
        ))).not.toBe('none');
        await page.locator('#ladder-stats > summary').click();
        expect(await page.evaluate(() => (
          getComputedStyle(document.querySelector('#ladder-stats .mm-summary-meta')!).display
        ))).toBe('none');

        const readVisibleStats = () => page.evaluate(() => ({
          saved: localStorage.getItem('pkmn-ladder-versions'),
          mode: (
            document.querySelector('input[name="versions"]:checked') as HTMLInputElement
          )?.value,
          statsVersions: Array.from(document.querySelectorAll(
            '#ladder-stats [data-stats-pane]:not(.hide) ' +
            'table.stats-table tbody tr:not(.hide):not(.stats-empty-row)'
          )).map(tr => tr.querySelector('td')?.textContent?.trim() ?? ''),
          standingsCount: document.querySelectorAll(
            '#standings .standings-table tbody tr:not(.hide)'
          ).length,
          emptyHidden: document.querySelector('#ladder-stats tr.stats-empty-row')
            ?.classList.contains('hide') ?? true,
        }));

        // Default Active shows active versions (1.0.0 + secondary 1.5.0 + Foul Play 1.0.0)
        // and hides retired 0.9.0.
        const initial = await readVisibleStats();
        expect(initial.saved).toBeNull();
        expect(initial.mode).toBe('active');
        expect(initial.statsVersions.sort()).toEqual([
          '0 ERROR 1.0.0',
          '0 ERROR 1.5.0',
          'Foul Play 1.0.0',
        ]);
        expect(initial.standingsCount).toBe(3);
        expect(initial.emptyHidden).toBe(true);

        // Switching to Best saves to localStorage and keeps only best per agent in Stats.
        await page.locator('label[for="ver-best"]').click();
        const best = await readVisibleStats();
        expect(best.saved).toBe('best');
        expect(best.mode).toBe('best');
        expect(best.statsVersions.sort()).toEqual(['0 ERROR 1.0.0', 'Foul Play 1.0.0']);
        expect(best.standingsCount).toBe(2);
        expect(best.emptyHidden).toBe(true);

        // Switching to All includes retired 0.9.0 in Stats without breaking Standings counts.
        await page.locator('label[for="ver-all"]').click();
        const all = await readVisibleStats();
        expect(all.saved).toBe('all');
        expect(all.mode).toBe('all');
        expect(all.statsVersions.sort()).toEqual([
          '0 ERROR 0.9.0 (retired)',
          '0 ERROR 1.0.0',
          '0 ERROR 1.5.0',
          'Foul Play 1.0.0',
        ]);
        expect(all.standingsCount).toBe(4);

        // Switching back to Active restores the 3 active Stats rows (not an empty table!).
        await page.locator('label[for="ver-active"]').click();
        const backToActive = await readVisibleStats();
        expect(backToActive.saved).toBe('active');
        expect(backToActive.statsVersions.sort()).toEqual([
          '0 ERROR 1.0.0',
          '0 ERROR 1.5.0',
          'Foul Play 1.0.0',
        ]);

        // Select Best and navigate to another ladder (ADV): restored automatically!
        await page.locator('label[for="ver-best"]').click();
        await page.goto(`${baseUrl}/arena/ladders/adv/`, {waitUntil: 'domcontentloaded'});
        await page.locator('#ladder-stats > summary').click();
        const advRestored = await readVisibleStats();
        expect(advRestored.mode).toBe('best');
        expect(advRestored.statsVersions.sort()).toEqual(['0 ERROR 1.0.0', 'Foul Play 1.0.0']);

        // Saved `best` must NOT hide entrants on an upcoming ladder (filter nav is hidden).
        await page.goto(`${baseUrl}/arena/ladders/sv/`, {waitUntil: 'domcontentloaded'});
        expect(await page.evaluate(() => (
          document.querySelectorAll('#standings .standings-table tbody tr:not(.hide)').length
        ))).toBe(2);

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('remembers ruleset selector choice in localStorage and clears on archival', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-ladder-season-persist-'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds);
      const vgcSettling = db.getLadder('gen9championsvgc2026regmc')!;
      const vgcUpcoming = db.getLadder('gen9championsvgc2026regmd')!;
      expect(vgcSettling.status).toBe('settling');
      expect(vgcUpcoming.status).toBe('upcoming');

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds + 60,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds + 60,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const page = await ctx.newPage();

        // 1. Default `/arena/ladders/vgc/` renders upcoming Reg M-D with nothing stored.
        await page.goto(`${baseUrl}/arena/ladders/vgc/`, {waitUntil: 'domcontentloaded'});
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/vgc/');
        expect(await page.locator('#season-select').inputValue()).toBe('/arena/ladders/vgc/');
        expect(await page.evaluate(() => localStorage.getItem('pkmn-ladder-seasons'))).toBeNull();

        // 2. Switching to settling Reg M-C navigates and persists per-slot choice.
        const settlingPath = `/arena/ladders/${vgcSettling.id}/`;
        await Promise.all([
          page.waitForURL(`**${settlingPath}`),
          page.locator('#season-select').selectOption(settlingPath),
        ]);
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem('pkmn-ladder-seasons') || '{}'))
        ).toEqual({vgc: {id: vgcSettling.id, status: 'settling'}});

        // 3. Pressing Back right after switching does not trap the user in a redirect loop.
        await page.goBack({waitUntil: 'domcontentloaded'});
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/vgc/');

        // 4. Navigating to another format and clicking VGC returns directly to settling Reg M-C.
        await page.goto(`${baseUrl}/arena/ladders/rby/`, {waitUntil: 'domcontentloaded'});
        await Promise.all([
          page.waitForURL(`**${settlingPath}`),
          page.locator('main > nav[aria-label="Format"] a[href="/arena/ladders/vgc/"]').click(),
        ]);
        expect(new URL(page.url()).pathname).toBe(settlingPath);

        // Pressing Back after an auto-redirect lands cleanly on RBY (location.replace).
        await page.goBack({waitUntil: 'domcontentloaded'});
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');

        // 5. Clicking `next: Reg M-D` on the settling page clears storage and opens Reg M-D.
        await page.goto(`${baseUrl}${settlingPath}`, {waitUntil: 'domcontentloaded'});
        await Promise.all([
          page.waitForURL('**/arena/ladders/vgc/'),
          page.locator('p.ladder-status a[data-season-status="upcoming"]').click(),
        ]);
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/vgc/');
        expect(await page.evaluate(() => localStorage.getItem('pkmn-ladder-seasons'))).toBeNull();

        // 6. Save settling Reg M-C again, then archive Reg M-C & open Reg M-D:
        //    visiting `/arena/ladders/vgc/` auto-clears the expired settling choice.
        await Promise.all([
          page.waitForURL(`**${settlingPath}`),
          page.locator('#season-select').selectOption(settlingPath),
        ]);
        db.setLadderStatus(vgcSettling.id, 'archived', nowSeconds + 120);
        db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(vgcUpcoming.id);
        await page.goto(`${baseUrl}/arena/ladders/vgc/`, {waitUntil: 'domcontentloaded'});
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/vgc/');
        expect(await page.evaluate(() => localStorage.getItem('pkmn-ladder-seasons'))).toBeNull();

        // 7. Explicitly selecting an already-archived season IS remembered until switched back.
        await Promise.all([
          page.waitForURL(`**${settlingPath}`),
          page.locator('#season-select').selectOption(settlingPath),
        ]);
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem('pkmn-ladder-seasons') || '{}'))
        ).toEqual({vgc: {id: vgcSettling.id, status: 'archived'}});
        await page.goto(`${baseUrl}/arena/ladders/vgc/`, {waitUntil: 'domcontentloaded'});
        await page.waitForURL(`**${settlingPath}`);
        expect(new URL(page.url()).pathname).toBe(settlingPath);

        // Switching back to active Reg M-D clears storage and stays on `/arena/ladders/vgc/`.
        await Promise.all([
          page.waitForURL('**/arena/ladders/vgc/'),
          page.locator('#season-select').selectOption('/arena/ladders/vgc/'),
        ]);
        expect(await page.evaluate(() => localStorage.getItem('pkmn-ladder-seasons'))).toBeNull();
        await page.goto(`${baseUrl}/arena/ladders/vgc/`, {waitUntil: 'domcontentloaded'});
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/vgc/');

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('clicking a project in VGC context opens its VGC profile tab at top', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-vgc-link-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds - 3600);
      db.syncProjectsFromYaml(
        '- name: Incin\n  active: 2026\n  arena: {qualified: true, owners: {inc: inc.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bet: bet.2}}\n',
        undefined,
        nowSeconds - 3600
      );
      db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
      const rby = db.getActiveLadderBySlot('rby')!;
      const vgc = db.getLadder('gen9championsvgc2026regmc')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, vgc.id);

      const incin = db.getAgentBySlug('incin')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('incin', ['rby', 'vgc'], nowSeconds - 3600);
      db.setAgentLadders('beta', ['rby', 'vgc'], nowSeconds - 3600);
      const enroll = (agentId: number, ladderIds: string[], ver: string, ch: string): number => {
        const sub = db.createSubmission({
          agentId,
          version: ver,
          package: 'bundle',
          url: `https://github.com/pkmn/${ch}.tar.zst`,
          sha256: ch.repeat(64),
          ladderIds,
          now: nowSeconds - 1800,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: nowSeconds - 1700,
        });
        return sub.id;
      };
      const incinRby = enroll(incin.id, [rby.id], '1.0.0', 'a');
      const betaRby = enroll(beta.id, [rby.id], '1.0.0', 'b');
      const incinVgc = enroll(incin.id, [vgc.id], '2.0.0', 'c');
      db.db.prepare(
        'UPDATE ladder_entries SET se = 25, ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
      ).run(nowSeconds - 1600, vgc.id, incinVgc);
      db.refundCooldown('incin', nowSeconds - 1500);
      const incinVgc2 = enroll(incin.id, [vgc.id], '2.1.0', 'e');
      const betaVgc = enroll(beta.id, [vgc.id], '2.0.0', 'd');

      const record = (id: string, ladderId: string, p1: number, p2: number) => {
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: p1,
            p2VersionId: p2,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 15,
            game2Turns: 16,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 256,
            p1Game2PeakRam: 256,
            p2Game1PeakRam: 256,
            p2Game2PeakRam: 256,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 138,
            p2Game1BankSeconds: 135,
            p2Game2BankSeconds: 132,
            p1Game1MeanTurnMillis: 40,
            p1Game2MeanTurnMillis: 42,
            p2Game1MeanTurnMillis: 45,
            p2Game2MeanTurnMillis: 46,
            completedAt: nowSeconds - 60,
          },
        });
      };
      record('rby-e2e-1', rby.id, incinRby, betaRby);
      record('vgc-e2e-1', vgc.id, incinVgc, betaVgc);
      record('vgc-e2e-2', vgc.id, incinVgc2, betaVgc);

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const page = await ctx.newPage();

        await page.goto(`${baseUrl}/arena/ladders/vgc/`, {waitUntil: 'domcontentloaded'});
        await page.locator('#standings tr', {hasText: '2.1.0'}).locator('a', {
          hasText: 'Incin',
        }).first().click();
        await page.waitForSelector('#versions .profile-pane[data-ladder="vgc"]:not(.hide)');
        await page.waitForFunction(() => (
          (document.getElementById('ver-select') as HTMLSelectElement | null)?.value === '2.1.0'
        ));

        const afterClick = await page.evaluate(() => ({
          url: location.pathname + location.search + location.hash,
          vgcChecked: (document.getElementById('lad-vgc') as HTMLInputElement)?.checked,
          selectedVer: (document.getElementById('ver-select') as HTMLSelectElement)?.value,
          rbyHidden: document
            .querySelector('#versions .profile-pane[data-ladder="rby"]')
            ?.classList.contains('hide'),
          scrollY: window.scrollY,
        }));
        expect(afterClick.url).toBe('/projects/incin/?v=2.1.0#vgc');
        expect(afterClick.vgcChecked).toBe(true);
        expect(afterClick.selectedVer).toBe('2.1.0');
        expect(afterClick.rbyHidden).toBe(true);
        expect(afterClick.scrollY).toBe(0);

        // Clicking Beta from Incin's VGC H2H pane opens Beta's VGC tab on version 2.0.0.
        await Promise.all([
          page.waitForURL('**/projects/beta/?v=2.0.0#vgc', {waitUntil: 'domcontentloaded'}),
          page.locator('#matchups .profile-pane[data-ladder="vgc"] a', {
            hasText: 'Beta',
          }).first().click(),
        ]);
        await page.waitForSelector('#versions .profile-pane[data-ladder="vgc"]:not(.hide)');
        expect(await page.evaluate(() => location.pathname + location.search + location.hash))
          .toBe('/projects/beta/?v=2.0.0#vgc');

        // Full ladder ID hash aliases to the matching ladder tab when its profile key is slot.
        await page.goto(
          `${baseUrl}/projects/incin/#${vgc.id.toLowerCase()}`,
          {waitUntil: 'domcontentloaded'}
        );
        await page.waitForSelector('#versions .profile-pane[data-ladder="vgc"]:not(.hide)');
        expect(await page.evaluate(() => (
          (document.getElementById('lad-vgc') as HTMLInputElement)?.checked
        ))).toBe(true);

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('/arena/stats/ hides scatter plot on All and colors per-ladder tabs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-stats-scatter-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds - 3600);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alp: alp.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bet: bet.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {gam: gam.3}}\n',
        undefined,
        nowSeconds - 3600
      );
      db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
      const rby = db.getActiveLadderBySlot('rby')!;
      const vgc = db.getLadder('gen9championsvgc2026regmc')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, vgc.id);

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      for (const slug of ['alpha', 'beta', 'gamma']) {
        db.setAgentLadders(slug, ['rby', 'vgc'], nowSeconds - 3600);
      }
      const enroll = (agentId: number, ladderIds: string[], ver: string, ch: string): number => {
        const sub = db.createSubmission({
          agentId,
          version: ver,
          package: 'bundle',
          url: `https://github.com/pkmn/${ch}.tar.zst`,
          sha256: ch.repeat(64),
          ladderIds,
          now: nowSeconds - 1800,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: nowSeconds - 1700,
        });
        return sub.id;
      };
      const aRby = enroll(alpha.id, [rby.id], '1.0.0', 'a');
      const bRby = enroll(beta.id, [rby.id], '1.0.0', 'b');
      const gRby = enroll(gamma.id, [rby.id], '1.0.0', 'c');
      const aVgc = enroll(alpha.id, [vgc.id], '2.0.0', 'd');
      const bVgc = enroll(beta.id, [vgc.id], '2.0.0', 'e');

      const record = (
        id: string,
        ladderId: string,
        p1: number,
        p2: number,
        p1Millis: number,
        p2Millis: number
      ) => {
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: p1,
            p2VersionId: p2,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 15,
            game2Turns: 16,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 256,
            p1Game2PeakRam: 256,
            p2Game1PeakRam: 256,
            p2Game2PeakRam: 256,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 138,
            p2Game1BankSeconds: 135,
            p2Game2BankSeconds: 132,
            p1Game1MeanTurnMillis: p1Millis,
            p1Game2MeanTurnMillis: p1Millis,
            p2Game1MeanTurnMillis: p2Millis,
            p2Game2MeanTurnMillis: p2Millis,
            completedAt: nowSeconds - 60,
          },
        });
      };
      // Alpha is fastest & highest (Pareto), Gamma is slowest & highest (Pareto),
      // Beta is dominated (slower than Alpha, lower Elo than Alpha).
      record('rby-sc-1', rby.id, aRby, bRby, 50, 200);
      record('rby-sc-2', rby.id, gRby, aRby, 800, 50);
      record('rby-sc-3', rby.id, gRby, bRby, 800, 200);
      record('vgc-sc-1', vgc.id, aVgc, bVgc, 100, 400);

      db.db.prepare('UPDATE ladder_entries SET elo = ? WHERE ladder_id = ? AND version_id = ?')
        .run(1600, rby.id, aRby);
      db.db.prepare('UPDATE ladder_entries SET elo = ? WHERE ladder_id = ? AND version_id = ?')
        .run(1450, rby.id, bRby);
      db.db.prepare('UPDATE ladder_entries SET elo = ? WHERE ladder_id = ? AND version_id = ?')
        .run(1700, rby.id, gRby);

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const page = await ctx.newPage();

        await page.goto(`${baseUrl}/arena/stats/`, {waitUntil: 'domcontentloaded'});
        const readScatter = () => page.evaluate(() => {
          const fig = document.getElementById('scatter-svg')!;
          const poly = fig.querySelector('polyline');
          const fills = Array.from(fig.querySelectorAll('circle.sc-dot')).map(
            c => c.getAttribute('fill')
          );
          return {
            hidden: fig.classList.contains('hide'),
            hasSvg: fig.querySelector('svg') !== null,
            polyStroke: poly?.getAttribute('stroke') ?? null,
            fills,
          };
        });

        const allState = await readScatter();
        expect(allState.hidden).toBe(true);
        expect(allState.hasSvg).toBe(false);

        await page.locator('label[for="as-rby"]').click();
        const rbyState = await readScatter();
        expect(rbyState.hidden).toBe(false);
        expect(rbyState.hasSvg).toBe(true);
        expect(rbyState.polyStroke).toBe('var(--orb-red)');
        expect(rbyState.fills).toContain('var(--orb-red)');
        expect(
          rbyState.fills.some(f => f?.includes('color-mix(in oklab, var(--orb-red)'))
        ).toBe(true);

        await page.locator('label[for="as-vgc"]').click();
        const vgcState = await readScatter();
        expect(vgcState.hidden).toBe(false);
        expect(vgcState.fills.every(f => f?.includes('var(--hl-keyword)'))).toBe(true);

        await page.locator('label[for="as-all"]').click();
        const backToAll = await readScatter();
        expect(backToAll.hidden).toBe(true);
        expect(backToAll.hasSvg).toBe(false);

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('touch tooltips work on 375px mobile without hijacking links or desktop', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-touch-tip-e2e-'));
    const db = new Database(path.join(tmpDir, 'arena.sqlite'));
    try {
      const now = Math.floor(Date.now() / 1000);
      db.syncLadders(undefined, now - 3600);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const ladder = db.getCurrentLadders()[0];
      db.syncProjectsFromYaml(
        [
          '- name: Alpha',
          '  active: 2026',
          '  arena:',
          '    owners:',
          '      scheibo: scheibo.513513',
          '- name: Bravo',
          '  active: 2026',
          '  arena:',
          '    owners:',
          '      pmariglia: pmariglia.535629',
        ].join('\n'),
        undefined,
        now - 1000
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const bravo = db.getAgentBySlug('bravo')!;
      db.setAgentLadders('alpha', [ladder.slot], now - 950);
      db.setAgentLadders('bravo', [ladder.slot], now - 950);
      const mkVer = (agentId: number, version: string) => {
        const v = db.createSubmission({
          agentId,
          version,
          package: 'bundle',
          url: `https://example.com/${agentId}-${version}.tar.zst`,
          sha256: String(agentId).repeat(64).slice(0, 64),
          ladderIds: [ladder.id],
          now: now - 900,
        });
        db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: now - 850});
        return v;
      };
      const va = mkVer(alpha.id, '1.0.0');
      const vb = mkVer(bravo.id, '1.0.0');
      db.recordCompletedMatch({
        match: {
          id: 'touch-tip-m1',
          ladderId: ladder.id,
          p1VersionId: va.id,
          p2VersionId: vb.id,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 14,
          game2Turns: 16,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 256,
          p1Game2PeakRam: 256,
          p2Game1PeakRam: 256,
          p2Game2PeakRam: 256,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 138,
          p2Game1BankSeconds: 135,
          p2Game2BankSeconds: 132,
          p1Game1MeanTurnMillis: 120,
          p1Game2MeanTurnMillis: 110,
          p2Game1MeanTurnMillis: 180,
          p2Game2MeanTurnMillis: 170,
          completedAt: now - 180,
        },
      });

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        publicDir: tmpDir,
        arenaSecret: E2E_ARENA_SECRET,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
      });
      arenaHandle.setLiveState({
        stale: false,
        updatedAt: now,
        live: {
          heartbeatSeq: 5,
          matchId: 'touch-live-1',
          ladderId: ladder.id,
          slot: ladder.slot,
          format: ladder.format,
          game: 1,
          phase: 'battle',
          turn: 4,
          activeSlot: 'p1',
          startedAt: now - 20,
          turnStartedAt: now - 2,
          turnBudgetSeconds: 150,
          incrementSeconds: 5,
          p1: {
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            bankSeconds: 138,
            lastTurnMillis: 250,
            meanTurnMillis: 210,
            ram: 512,
            pokemon: [
              {percent: 86, color: 'green'},
              {percent: 45, color: 'yellow'},
              {percent: 0, color: 'fainted'},
            ],
          },
          p2: {
            slug: 'bravo',
            name: 'Bravo',
            version: '1.0.0',
            bankSeconds: 142,
            lastTurnMillis: 280,
            meanTurnMillis: 240,
            ram: 640,
            pokemon: [
              {percent: 72, color: 'green'},
              {percent: 18, color: 'red'},
            ],
          },
          winHistory: [
            {turn: 0, p1: 0.50, p2: 0.50},
            {turn: 1, p1: 0.56, p2: 0.45},
            {turn: 2, p1: 0.63, p2: 0.39},
            {turn: 3, p1: 0.71, p2: 0.32},
          ],
        },
      });

      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});

        // Desktop mouse clicks must NOT trigger `#pkmn-tooltip`.
        const desktopCtx = await browser.newContext({viewport: {width: 1024, height: 768}});
        const desktopPage = await desktopCtx.newPage();
        desktopPage.setDefaultTimeout(4000);
        await desktopPage.goto(`${baseUrl}/arena/battles/`, {waitUntil: 'domcontentloaded'});
        await desktopPage.locator('#live-panel [title]').first().click();
        expect(await desktopPage.locator('#pkmn-tooltip:not(.hide)').count()).toBe(0);
        await desktopCtx.close();

        // Mobile 375px touch context.
        const touchCtx = await browser.newContext({
          viewport: {width: 375, height: 667},
          hasTouch: true,
          isMobile: true,
        });
        const page = await touchCtx.newPage();
        page.setDefaultTimeout(4000);
        await page.goto(`${baseUrl}/arena/battles/`, {waitUntil: 'domcontentloaded'});

        // 1. Tapping a `.hp-orb` toggles inline HP % without opening `#pkmn-tooltip`.
        const orb = page.locator('#live-panel .hp-orb.green').first();
        await orb.tap();
        const pop = page.locator('#pkmn-tooltip');
        const hasShowHp = await page.evaluate(
          () => document.documentElement.classList.contains('show-hp-pct')
        );
        expect(hasShowHp).toBe(true);
        expect(await page.locator('#pkmn-tooltip:not(.hide)').count()).toBe(0);

        // Tapping a regular `[title]` target opens `#pkmn-tooltip` clamped in viewport, and
        // re-tapping toggles it closed.
        const ramTip = page.locator('#live-panel span[title*="Physical memory"]').first();
        await ramTip.tap();
        await pop.waitFor({state: 'visible'});
        expect(await pop.textContent()).toContain('Physical memory (14 GiB limit)');
        const popBox = await pop.evaluate(el => {
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            right: r.right,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        expect(popBox.left).toBeGreaterThanOrEqual(0);
        expect(popBox.right).toBeLessThanOrEqual(375);
        expect(popBox.scrollWidth).toBeLessThanOrEqual(popBox.innerWidth);
        await ramTip.tap();
        expect(await pop.evaluate(el => el.classList.contains('hide'))).toBe(true);

        // 2. Touch tap and scrub on `.ai-chart-plot` opens/updates `.ai-chart-tip` and persists.
        const chartTip = page.locator('#live-panel .ai-chart-tip');
        const hit1 = page.locator('#live-panel .ai-chart-hit[data-turn="1"]');
        const hit2 = page.locator('#live-panel .ai-chart-hit[data-turn="2"]');
        await hit2.tap();
        expect(await chartTip.evaluate(el => el.classList.contains('hide'))).toBe(false);
        expect(await chartTip.textContent()).toContain('Turn 2');
        const box1 = await hit1.boundingBox();
        const box2 = await hit2.boundingBox();
        expect(box1 && box2).toBeTruthy();
        await page.evaluate(({x1, x2, y}) => {
          const hit = document.querySelector('#live-panel .ai-chart-hit[data-turn="2"]')!;
          hit.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, pointerType: 'touch', pointerId: 7, clientX: x2, clientY: y,
          }));
          document.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true, pointerType: 'touch', pointerId: 7, clientX: x1, clientY: y,
          }));
          document.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true, pointerType: 'touch', pointerId: 7, clientX: x1, clientY: y,
          }));
        }, {x1: box1!.x + box1!.width / 2, x2: box2!.x + box2!.width / 2, y: box1!.y + 10});
        expect(await chartTip.textContent()).toContain('Turn 1');
        await page.locator('h1').tap();
        expect(await chartTip.evaluate(el => el.classList.contains('hide'))).toBe(true);

        // 2b. Opening Matchmaking hides its muted summary meta, renders the formula on a single
        //     line without horizontal overflow across all 4 captured widths, and tapping `.mm-term`
        //     toggles highlight and dismisses outside.
        expect(await page.evaluate(() => (
          getComputedStyle(document.querySelector('#matchmaking-details .mm-summary-meta')!).display
        ))).not.toBe('none');
        await page.locator('#matchmaking-details .mm-summary-title').tap();
        expect(await page.evaluate(() => (
          getComputedStyle(document.querySelector('#matchmaking-details .mm-summary-meta')!).display
        ))).toBe('none');
        const checkFormulaSingleLine = async () => {
          for (const width of [1280, 744, 390, 375]) {
            await page.setViewportSize({width, height: 667});
            const formulaBox = await page.evaluate(() => {
              const el = document.querySelector('.mm-formula') as HTMLElement;
              const terms = Array.from(el.querySelectorAll<HTMLElement>('.mm-term'))
                .filter(t => t.offsetParent !== null)
                .map(t => t.getBoundingClientRect());
              const topMin = Math.min(...terms.map(r => r.top));
              const topMax = Math.max(...terms.map(r => r.top));
              return {
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                topSpread: topMax - topMin,
              };
            });
            expect(formulaBox.scrollWidth).toBeLessThanOrEqual(formulaBox.clientWidth + 1);
            expect(formulaBox.topSpread).toBeLessThan(15);
          }
        };
        await checkFormulaSingleLine();
        const singleScope = page.locator('input[name="mmscope"]:not([value="all"])').first();
        if (await singleScope.count() > 0) {
          await singleScope.check({force: true});
          await checkFormulaSingleLine();
          await page.locator('input[name="mmscope"][value="all"]').check({force: true});
        }
        await page.locator('.mm-formula-summary').tap();
        const mmTerm = page.locator('.mm-term').first();
        const hlCls = `hl-${(await mmTerm.getAttribute('data-hl')) ?? ''}`;
        await mmTerm.tap();
        expect(await page.locator(`.mm-table.${hlCls}`).count()).toBeGreaterThan(0);
        await page.locator('h1').tap();
        expect(await page.locator(`.mm-table.${hlCls}`).count()).toBe(0);

        // 3. On `/arena/stats/`, tapping a sortable `th[title]` sorts AND shows `#pkmn-tooltip`,
        //    and tapping `.tp-bar` / `.sc-dot` toggles `#stats-tooltip`.
        await page.goto(`${baseUrl}/arena/stats/`, {waitUntil: 'domcontentloaded'});
        const readAgentOrder = () => page.evaluate(() => (
          Array.from(document.querySelectorAll('#stats-agents-body tr')).map(tr => tr.textContent)
        ));
        const beforeSort = await readAgentOrder();
        expect(beforeSort.length).toBeGreaterThanOrEqual(2);
        const sortTh = page.locator('th[data-sort="elo"][title]').first();
        const expectedTip = (await sortTh.getAttribute('title')) ?? '';
        await sortTh.tap();
        await pop.waitFor({state: 'visible'});
        expect(await pop.textContent()).toBe(expectedTip);
        expect(await readAgentOrder()).toEqual([...beforeSort].reverse());

        const bar = page.locator('#throughput-svg .tp-bar').first();
        await bar.tap();
        const statsTip = page.locator('#stats-tooltip');
        expect(await statsTip.evaluate(el => el.classList.contains('hide'))).toBe(false);
        expect(await pop.evaluate(el => el.classList.contains('hide'))).toBe(true);
        await bar.tap();
        expect(await statsTip.evaluate(el => el.classList.contains('hide'))).toBe(true);

        await page.locator('label[for="as-rby"]').tap();
        const dot = page.locator('#scatter-svg .sc-dot').first();
        await dot.waitFor({state: 'visible'});
        await dot.tap();
        expect(await statsTip.evaluate(el => el.classList.contains('hide'))).toBe(false);
        await dot.tap();
        expect(await statsTip.evaluate(el => el.classList.contains('hide'))).toBe(true);

        // 3b. SVG `<title>` children (e.g. rating history dots) open `#pkmn-tooltip` on tap.
        await page.evaluate(() => {
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('width', '40');
          svg.setAttribute('height', '40');
          const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          circle.id = 'test-svg-dot';
          circle.setAttribute('cx', '20');
          circle.setAttribute('cy', '20');
          circle.setAttribute('r', '10');
          const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
          title.textContent = '1.1.0';
          circle.appendChild(title);
          svg.appendChild(circle);
          document.body.prepend(svg);
        });
        await page.locator('#test-svg-dot').tap();
        await pop.waitFor({state: 'visible'});
        expect(await pop.textContent()).toBe('1.1.0');
        await page.locator('#test-svg-dot').tap();
        expect(await pop.evaluate(el => el.classList.contains('hide'))).toBe(true);

        // 4. Tapping an `<a>` navigates directly (never hijacked).
        const firstLink = page.locator('a[href="/arena/"]').first();
        await firstLink.tap();
        await page.waitForURL('**/arena/');

        await touchCtx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('sorting #ladder-stats Pools table keeps expandable detail rows paired', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <!doctype html>
        <html><body>
          <details id="ladder-stats" open>
            <summary>Stats</summary>
            <div data-stats-pane="pools">
              <table class="stats-table">
                <thead>
                  <tr>
                    <th class="sortable" data-col="0" data-type="str">Pool</th>
                    <th class="sortable" data-col="1" data-type="num">Matches</th>
                  </tr>
                </thead>
                <tbody>
                  <tr class="battle-row pool-row" data-pool-id="1">
                    <td data-val="beta">Beta</td>
                    <td data-val="10">10</td>
                  </tr>
                  <tr class="battle-detail-row hide" data-pool-detail="1">
                    <td colspan="2">Beta teams</td>
                  </tr>
                  <tr class="battle-row pool-row" data-pool-id="2">
                    <td data-val="alpha">Alpha</td>
                    <td data-val="50">50</td>
                  </tr>
                  <tr class="battle-detail-row hide" data-pool-detail="2">
                    <td colspan="2">Alpha teams</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
          <script>${bundleClient('client-ladder-stats')}</script>
        </body></html>
      `);
      const readOrder = () => page.evaluate(() => (
        Array.from(document.querySelectorAll('tbody > tr')).map(tr => (
          tr.getAttribute('data-pool-id')
            ? `row:${tr.getAttribute('data-pool-id')}`
            : `detail:${tr.getAttribute('data-pool-detail')}`
        ))
      ));

      await page.locator('th[data-col="1"]').click();
      expect(await readOrder()).toEqual(['row:2', 'detail:2', 'row:1', 'detail:1']);
      await page.locator('th[data-col="1"]').click();
      expect(await readOrder()).toEqual(['row:1', 'detail:1', 'row:2', 'detail:2']);
    } finally {
      await browser.close();
    }
  }, 15_000);

  test('pool team indices stay single-line in wide proportional fonts', async () => {
    const arenaCss = fs.readFileSync(root('static', 'style', 'arena.css'), 'utf8');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({viewport: {width: 1280, height: 800}});
      const items = [1, 10, 17, 20, 100].map((idx, i) => `
        <div class="pool-team-item">
          <span class="pool-team-idx">#${idx}</span>
          <button type="button" class="pool-team-btn">sprites</button>
          <strong class="pool-team-pct num">${i === 0 ? '100.0%' : '70.0%'}</strong>
          <span class="pool-team-meta muted">(6–5 · 30 games)</span>
        </div>
      `).join('');
      await page.setContent(`
        <!doctype html>
        <html>
          <head>
            <style>
              body { font-family: "DejaVu Sans", sans-serif; overflow-wrap: break-word; }
              ${arenaCss}
            </style>
          </head>
          <body><div class="pool-teams-list">${items}</div></body>
        </html>
      `);
      const results = await page.evaluate(() => (
        Array.from(document.querySelectorAll('.pool-team-item')).map(row => {
          const idx = row.querySelector<HTMLElement>('.pool-team-idx')!;
          const btn = row.querySelector<HTMLElement>('.pool-team-btn')!;
          const pct = row.querySelector<HTMLElement>('.pool-team-pct')!;
          const meta = row.querySelector<HTMLElement>('.pool-team-meta')!;
          const textLines = (el: HTMLElement) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length;
          };
          return {
            label: idx.textContent,
            idxLines: textLines(idx),
            pctLines: textLines(pct),
            idxOverlapsBtn: idx.getBoundingClientRect().right > btn.getBoundingClientRect().left,
            pctOverlapsMeta: pct.getBoundingClientRect().right > meta.getBoundingClientRect().left,
          };
        })
      ));
      for (const r of results) {
        expect(r.idxLines).toBe(1);
        expect(r.pctLines).toBe(1);
        expect(r.idxOverlapsBtn).toBe(false);
        expect(r.pctOverlapsMeta).toBe(false);
      }
    } finally {
      await browser.close();
    }
  }, 15_000);

  test('inline #anchor-elo popover recalculates ladder page and resets on Escape', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-anchor-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds - 86400);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {a: a.1}}\n' +
        '- name: AnchorRef\n  active: 2026\n  arena: {qualified: true, owners: {b: b.2}}\n',
        undefined,
        nowSeconds - 86400
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const anchorAgent = db.getAgentBySlug('anchorref')!;
      db.setAgentLadders('alpha', ['rby'], nowSeconds - 86400);
      db.setAgentLadders('anchorref', ['rby'], nowSeconds - 86400);
      const enroll = (agentId: number, version: string, ch: string) => {
        const sub = db.createSubmission({
          agentId,
          version,
          package: 'oci',
          url: `ghcr.io/pkmn-ai/test:${agentId}-${version}`,
          sha256: ch.repeat(64),
          ladderIds: [rby.id],
          now: nowSeconds - 86400,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: nowSeconds - 86395,
        });
        return sub.id;
      };
      const aId = enroll(alpha.id, '1.0.0', 'a');
      const bId = enroll(anchorAgent.id, '1.0.0', 'b');
      db.db.prepare(
        'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
      ).run(rby.id, bId);
      for (let k = 0; k < 60; k++) {
        const g1: 'W' | 'L' = k % 5 === 0 ? 'L' : 'W';
        const g2: 'W' | 'L' = k % 3 === 0 ? 'L' : 'W';
        const category = (g1 === 'W' && g2 === 'W')
          ? 'WW'
          : (g1 === 'L' && g2 === 'L')
            ? 'LL'
            : 'WL';
        db.recordCompletedMatch({
          match: {
            id: `rby-anc-${k}`,
            ladderId: rby.id,
            p1VersionId: aId,
            p2VersionId: bId,
            seed: '1,2,3,4',
            game1Outcome: g1,
            game2Outcome: g2,
            category,
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 400,
            p1Game2PeakRam: 400,
            p2Game1PeakRam: 400,
            p2Game2PeakRam: 400,
            p1Game1BankSeconds: 120,
            p1Game2BankSeconds: 120,
            p2Game1BankSeconds: 120,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 50,
            p1Game2MeanTurnMillis: 50,
            p2Game1MeanTurnMillis: 60,
            p2Game2MeanTurnMillis: 60,
            completedAt: nowSeconds - 7170 + k * 60,
          },
        });
      }
      db.replacePsLadders(rby.id, [
        {
          rank: 1,
          format: 'gen1ou',
          elo: 1612,
          rpr: 1786,
          rprd: 32,
          gxe: 81.9,
          username: 'SpaceHunterX',
          fetchedAt: nowSeconds,
        },
        {
          rank: 10,
          format: 'gen1ou',
          elo: 1534,
          rpr: 1758,
          rprd: 34,
          gxe: 79.7,
          username: 'RBYVet',
          fetchedAt: nowSeconds,
        },
        {
          rank: 100,
          format: 'gen1ou',
          elo: 1488,
          rpr: 1712,
          rprd: 38,
          gxe: 75.5,
          username: 'TaurosLead',
          fetchedAt: nowSeconds,
        },
      ]);

      const app = polka();
      const arenaHandle = arena.register(app, {
        db,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const page = await ctx.newPage();
        await page.goto(`${baseUrl}/arena/ladders/rby/`, {waitUntil: 'domcontentloaded'});

        const readState = () => page.evaluate(() => {
          const rows = Array.from(
            document.querySelectorAll<HTMLTableRowElement>('#standings .standings-table tbody tr')
          );
          const alphaRow = rows.find(r => r.textContent?.includes('Alpha'))!;
          const anchorRow = rows.find(r => r.dataset.anchor === 'true')!;
          const mmAnchor = document.querySelector<HTMLElement>(
            '#mm-pane-entrants td[data-elo] .elo-val'
          );
          const mmQueueFirstElo = document.querySelector<HTMLElement>(
            '#mm-queue-tbody tt[data-mm-elo]'
          );
          const recordRow = document.querySelector<HTMLElement>(
            '#ladder-stats tr[data-peak-elo]'
          );
          const activePresets = Array.from(
            document.querySelectorAll<HTMLButtonElement>('#anchor-elo-menu .anchor-preset.active')
          ).map(btn => btn.dataset.anchorRank ?? btn.dataset.anchorMode ?? '');
          return {
            url: window.location.search,
            anchorVal: (document.getElementById('anchor-elo') as HTMLInputElement).value,
            anchorValid: (document.getElementById('anchor-elo') as HTMLInputElement).validity.valid,
            menuOpen: !document.getElementById('anchor-elo-menu')!.classList.contains('hide'),
            activePresets,
            alphaElo: Number((alphaRow.cells[2].textContent ?? '').split('±')[0].trim()),
            alphaGxe: alphaRow.cells[3].textContent?.trim(),
            alphaEst: alphaRow.cells[3].classList.contains('gxe-est'),
            anchorGxe: anchorRow.cells[3].textContent?.trim(),
            anchorEst: anchorRow.cells[3].classList.contains('gxe-est'),
            mmFirstElo: Number(mmAnchor?.textContent),
            mmQueueFirstElo: Number(mmQueueFirstElo?.textContent),
            recordTitle: recordRow?.getAttribute('title') ?? '',
            historyText: document.querySelector('#history .ver-pane:not(.hide) svg')?.textContent,
          };
        });

        const base = await readState();
        expect(base.anchorVal).toBe('1500');
        expect(base.menuOpen).toBe(false);
        expect(base.alphaEst).toBe(false);
        // Anchor is below the active played field mean (Alpha beat AnchorRef 16-4), so its
        // canonical Arena GXE is below 50% and Alpha's is symmetrically above 50%.
        expect(Number(base.anchorGxe?.replace('%', ''))).toBeLessThan(50);
        expect(Number(base.alphaGxe?.replace('%', ''))).toBeGreaterThan(50);

        await page.locator('#anchor-elo').click();
        expect((await readState()).menuOpen).toBe(true);

        await page.locator('#anchor-elo-menu button[data-anchor-preset="1612"]').click();
        const ps = await readState();
        expect(ps.menuOpen).toBe(false);
        expect(ps.url).toBe('?anchor=1612');
        expect(ps.anchorVal).toBe('1612');
        expect(ps.anchorValid).toBe(true);
        expect(ps.alphaElo).toBe(base.alphaElo + 112);
        expect(ps.alphaEst).toBe(true);
        expect(ps.anchorEst).toBe(true);
        expect(Number(ps.anchorGxe?.replace('%', ''))).toBeGreaterThan(75);
        expect(ps.mmFirstElo).toBe(base.mmFirstElo + 112);
        expect(ps.mmQueueFirstElo).toBe(base.mmQueueFirstElo + 112);
        expect(ps.recordTitle).toContain('Longest streaks:');
        expect(ps.recordTitle).not.toBe(base.recordTitle);
        expect(ps.historyText).toContain(`(${ps.alphaElo})`);

        await page.reload({waitUntil: 'domcontentloaded'});
        const reloaded = await readState();
        expect(reloaded.anchorVal).toBe('1612');
        expect(reloaded.alphaElo).toBe(ps.alphaElo);
        expect(reloaded.alphaEst).toBe(true);

        await page.locator('#anchor-elo').focus();
        await page.keyboard.press('Escape');
        const reset = await readState();
        expect(reset.url).toBe('');
        expect(reset.anchorVal).toBe('1500');
        expect(reset.alphaElo).toBe(base.alphaElo);
        expect(reset.alphaEst).toBe(false);
        expect(reset.anchorGxe).toBe(base.anchorGxe);
        expect(reset.alphaGxe).toBe(base.alphaGxe);
        expect(reset.mmFirstElo).toBe(base.mmFirstElo);
        expect(reset.mmQueueFirstElo).toBe(base.mmQueueFirstElo);
        expect(reset.recordTitle).toBe(base.recordTitle);

        // Keyboard users can Tab into #anchor-elo-menu and select PS #1, #10, and #100 with
        // ArrowDown + Enter (including PS #100 below 1500 in low-Elo formats like RBY).
        await page.locator('#anchor-elo').focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        const kbPs = await readState();
        expect(kbPs.anchorVal).toBe('1612');
        expect(kbPs.menuOpen).toBe(false);
        expect(kbPs.activePresets).toEqual(['1']);

        await page.locator('#anchor-elo').click();
        await page.locator('#anchor-elo-menu button[data-anchor-rank="10"]').click();
        const ps10 = await readState();
        expect(ps10.url).toBe('?anchor=1534');
        expect(ps10.anchorVal).toBe('1534');
        expect(ps10.alphaElo).toBe(base.alphaElo + 34);
        expect(ps10.anchorEst).toBe(true);
        expect(Number(ps10.anchorGxe?.replace('%', ''))).toBeGreaterThan(75);
        expect(ps10.activePresets).toEqual(['10']);

        await page.locator('#anchor-elo').click();
        await page.locator('#anchor-elo-menu button[data-anchor-rank="100"]').click();
        const ps100 = await readState();
        expect(ps100.url).toBe('?anchor=1488');
        expect(ps100.anchorVal).toBe('1488');
        expect(ps100.alphaElo).toBe(base.alphaElo - 12);
        expect(ps100.anchorEst).toBe(true);
        expect(Number(ps100.anchorGxe?.replace('%', ''))).toBeGreaterThan(70);
        expect(ps100.activePresets).toEqual(['100']);

        // When PS #100 happens to round to 1500, selecting it still switches to PS GXE rather
        // than Arena GXE and highlights only PS #100 until Arena is explicitly selected.
        db.upsertPsLadder({
          ladderId: rby.id,
          rank: 100,
          format: 'gen1ou',
          elo: 1500.2,
          rpr: 1712,
          rprd: 38,
          gxe: 75.5,
          username: 'TaurosLead',
          fetchedAt: nowSeconds,
        });
        await page.goto(`${baseUrl}/arena/ladders/rby/`, {waitUntil: 'domcontentloaded'});
        expect((await readState()).activePresets).toEqual(['arena']);
        await page.locator('#anchor-elo').click();
        await page.locator('#anchor-elo-menu button[data-anchor-rank="100"]').click();
        const ps100At1500 = await readState();
        expect(ps100At1500.url).toBe('?anchor=1500');
        expect(ps100At1500.anchorVal).toBe('1500');
        expect(ps100At1500.anchorEst).toBe(true);
        expect(Number(ps100At1500.anchorGxe?.replace('%', ''))).toBeGreaterThan(70);
        expect(ps100At1500.activePresets).toEqual(['100']);

        await page.reload({waitUntil: 'domcontentloaded'});
        const reloaded1500 = await readState();
        expect(reloaded1500.anchorEst).toBe(true);
        expect(reloaded1500.activePresets).toEqual(['100']);

        await page.locator('#anchor-elo').click();
        await page.locator('#anchor-elo-menu button[data-anchor-mode="arena"]').click();
        const backToArena = await readState();
        expect(backToArena.url).toBe('');
        expect(backToArena.anchorEst).toBe(false);
        expect(backToArena.anchorGxe).toBe(base.anchorGxe);
        expect(backToArena.activePresets).toEqual(['arena']);

        // Blank whitespace `?anchor=%20` is ignored rather than coerced to 0 -> 1000.
        await page.goto(`${baseUrl}/arena/ladders/rby/?anchor=%20`, {
          waitUntil: 'domcontentloaded',
        });
        expect((await readState()).anchorVal).toBe('1500');

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('left/right arrow keys switch clamped top-level selectors across pages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-arrows-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds - 86400);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {a: a.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {b: b.2}}\n',
        undefined,
        nowSeconds - 86400
      );
      db.syncDiscordMembers([{id: '100003', username: 'member_only'}], nowSeconds - 3600);
      const rby = db.getActiveLadderBySlot('rby')!;
      const adv = db.getActiveLadderBySlot('adv')!;
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby', 'adv'], nowSeconds - 86400);
      db.setAgentLadders('beta', ['rby', 'adv'], nowSeconds - 86400);
      const enroll = (agentId: number, version: string, ch: string, ladderIds: string[]) => {
        const sub = db.createSubmission({
          agentId,
          version,
          package: 'oci',
          url: `ghcr.io/pkmn-ai/test:${agentId}-${version}`,
          sha256: ch.repeat(64),
          ladderIds,
          now: nowSeconds - 86400,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: nowSeconds - 86395,
        });
        return sub.id;
      };
      const aId = enroll(alpha.id, '1.0.0', 'a', [rby.id, adv.id]);
      const bId = enroll(beta.id, '1.0.0', 'b', [rby.id, adv.id]);
      db.db.prepare(
        'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
      ).run(rby.id, bId);

      db.upsertTournament({
        id: '1',
        name: 'Tournament #1: Test',
        format: 'gen1ou',
        version: rby.version,
        status: 'running',
        gamesPerMatchup: 1,
        parallelTables: 2,
        hardware: 'CPU',
        startsAt: nowSeconds - 600,
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: alpha.id,
        versionId: aId,
        seed: 1,
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: beta.id,
        versionId: bId,
        seed: 2,
      });

      const authInstance = new auth.Auth({db, config: E2E_AUTH});
      const app = polka();
      authInstance.register(app);
      const arenaHandle = arena.register(app, {
        db,
        auth: authInstance,
        arenaSecret: E2E_ARENA_SECRET,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });
      const p1Clock: arena.BroadcastPlayer = {
        slug: 'alpha',
        name: 'Alpha',
        version: '1.0.0',
        bankSeconds: 150,
        thinking: true,
        incrementSeconds: 0,
      };
      const p2Clock: arena.BroadcastPlayer = {
        slug: 'beta',
        name: 'Beta',
        version: '1.0.0',
        bankSeconds: 150,
        thinking: false,
        incrementSeconds: 0,
      };
      arenaHandle.setTournamentBroadcast({
        tournamentId: '1',
        updatedAt: nowSeconds,
        seriesLeftHtml: 'Alpha vs. Beta',
        seriesRightHtml: 'Game 1',
        p1: p1Clock,
        p2: p2Clock,
        lines: ['|turn|1'],
        live: true,
        tables: [
          {
            table: 1,
            label: 'Table 1',
            stage: 'Round Robin',
            gameId: 't1-g1',
            live: true,
            p1: p1Clock,
            p2: p2Clock,
            lines: ['|turn|1'],
          },
          {
            table: 2,
            label: 'Table 2',
            stage: 'Round Robin',
            gameId: 't1-g2',
            live: true,
            p1: {...p2Clock, bankSeconds: 140},
            p2: {...p1Clock, bankSeconds: 140},
            lines: ['|turn|2'],
          },
        ],
      });
      survey.register(app, {
        db,
        auth: authInstance,
        staffDiscordIds: ['513513270670262284'],
        now: () => nowSeconds,
      });
      render.register(app, {
        db,
        arena: arenaHandle,
        publicDir: tmpDir,
        now: () => nowSeconds,
      });

      const server = http.createServer((req, res) => {
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 960, height: 720}});
        const token = auth.signToken(
          {
            discord: {id: '100003', username: 'member_only'},
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
          E2E_AUTH.sessionSecret
        );
        await ctx.addCookies([{
          name: auth.SESSION_COOKIE,
          value: encodeURIComponent(token),
          url: baseUrl,
        }]);
        const page = await ctx.newPage();

        // 1. Ladder format nav (/arena/ladders/:key/)
        await page.goto(`${baseUrl}/arena/ladders/rby/`, {waitUntil: 'domcontentloaded'});
        await page.keyboard.press('ArrowLeft');
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');

        await page.keyboard.press('Shift+ArrowRight');
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');

        await page.locator('#ver-active').focus();
        await page.keyboard.press('ArrowRight');
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');
        await page.locator('#ver-active').blur();

        await page.locator('#site-menu summary').click();
        await page.keyboard.press('ArrowRight');
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');
        await page.keyboard.press('Escape');

        await Promise.all([
          page.waitForURL('**/arena/ladders/adv/', {waitUntil: 'domcontentloaded'}),
          page.keyboard.press('ArrowRight'),
        ]);
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/adv/');

        await Promise.all([
          page.waitForURL('**/arena/ladders/rby/', {waitUntil: 'domcontentloaded'}),
          page.keyboard.press('ArrowLeft'),
        ]);
        expect(new URL(page.url()).pathname).toBe('/arena/ladders/rby/');

        // 2. Project profile format tabs (/projects/:slug/)
        await page.goto(`${baseUrl}/projects/alpha/`, {waitUntil: 'domcontentloaded'});
        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('#lad-rby').isChecked()).toBe(true);

        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => window.location.hash === '#adv');
        expect(await page.locator('#lad-adv').isChecked()).toBe(true);

        // Even when the radio itself is focused, ArrowRight clamps instead of wrapping.
        await page.locator('label[for="lad-adv"]').click();
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#lad-adv').isChecked()).toBe(true);
        expect(await page.evaluate(() => window.location.hash)).toBe('#adv');

        await page.keyboard.press('ArrowLeft');
        await page.waitForFunction(() => window.location.hash === '#rby');
        expect(await page.locator('#lad-rby').isChecked()).toBe(true);

        // 3. Projects directory filter (/projects/)
        await page.goto(`${baseUrl}/projects/`, {waitUntil: 'domcontentloaded'});
        expect(await page.locator('#all').isChecked()).toBe(true);
        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('#active').isChecked()).toBe(true);
        expect(
          await page.locator('.project:not([data-active]):not(.hide)').count()
        ).toBe(0);

        await page.locator('label[for="active"]').click();
        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('#active').isChecked()).toBe(true);

        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#all').isChecked()).toBe(true);
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#inactive').isChecked()).toBe(true);
        expect(await page.locator('.project[data-active]:not(.hide)').count()).toBe(0);
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#inactive').isChecked()).toBe(true);

        // 4. Survey tabs (/arena/survey/)
        await page.goto(`${baseUrl}/arena/survey/`, {waitUntil: 'domcontentloaded'});
        expect(await page.locator('#tab-form').isChecked()).toBe(true);

        await page.locator('#notes-input').focus();
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#tab-form').isChecked()).toBe(true);
        await page.locator('#notes-input').blur();

        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#tab-results').isChecked()).toBe(true);
        expect(await page.locator('#pane-results').isVisible()).toBe(true);
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('#tab-results').isChecked()).toBe(true);
        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('#tab-form').isChecked()).toBe(true);

        // 5. Tournament live broadcast tables (/arena/tournaments/:id/)
        await page.goto(`${baseUrl}/arena/tournaments/1/`, {waitUntil: 'domcontentloaded'});
        expect(await page.locator('input[data-table-num="1"]').isChecked()).toBe(true);
        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('input[data-table-num="1"]').isChecked()).toBe(true);
        await page.keyboard.press('ArrowDown');
        expect(await page.locator('input[data-table-num="1"]').isChecked()).toBe(true);

        await page.keyboard.press('ArrowRight');
        expect(await page.locator('input[data-table-num="2"]').isChecked()).toBe(true);
        expect(await page.evaluate(() => window.location.hash)).toBe('#table=2');

        await page.locator('label[for="tb-1-2"]').click();
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('input[data-table-num="2"]').isChecked()).toBe(true);

        await page.keyboard.press('ArrowLeft');
        expect(await page.locator('input[data-table-num="1"]').isChecked()).toBe(true);
        expect(await page.evaluate(() => window.location.hash)).toBe('#table=1');
        expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.id))
          .toBe('tb-1-1');

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);

  test('live-updates /arena/ hub settling rows and ladder LIVE bar over summary SSE', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-e2e-hub-sse-'));
    const nowSeconds = 1_760_000_000;
    const db = new Database(':memory:', {now: nowSeconds});
    try {
      db.syncLadders(undefined, nowSeconds - 3600);
      const vgcSettling = db.getLadder('gen9championsvgc2026regmc')!;
      const adv = db.getActiveLadderBySlot('adv')!;
      const sv = db.getActiveLadderBySlot('sv')!;
      db.db.prepare("UPDATE ladders SET status = 'settling' WHERE id = ?").run(vgcSettling.id);
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?")
        .run('gen9championsvgc2026regmd');
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(adv.id, sv.id);

      const app = polka();
      const pubDir = path.join(tmpDir, 'public');
      fs.mkdirSync(pubDir, {recursive: true});
      const arenaHandle = arena.register(app, {
        db, arenaSecret: E2E_ARENA_SECRET, publicDir: pubDir, now: () => nowSeconds,
      });
      render.register(app, {
        db, arena: arenaHandle, publicDir: pubDir, now: () => nowSeconds,
      });
      const server = http.createServer((req, res) => {
        if (req.url && /^\/index\.[^/]+\.css$/.test(req.url)) {
          const cssPath = root('public', req.url.slice(1));
          if (fs.existsSync(cssPath)) {
            res.writeHead(200, {'Content-Type': 'text/css; charset=utf-8'});
            res.end(fs.readFileSync(cssPath));
            return;
          }
        }
        void app.handler(req as polka.Request, res);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

      const makeLive = (
        matchId: string,
        ladderId: string,
        slot: 'vgc' | 'adv' | 'sv',
        format: string
      ) => ({
        heartbeatSeq: 1,
        matchId,
        ladderId,
        slot,
        format,
        game: 1 as const,
        turn: 2,
        activeSlot: 'p1' as const,
        turnStartedAt: nowSeconds - 1,
        turnBudgetSeconds: 60,
        incrementSeconds: 15,
        p1: {
          slug: 'alpha', name: 'Alpha', version: '1.0.0',
          bankSeconds: 150, lastTurnMillis: 100, meanTurnMillis: 100, ram: 256,
        },
        p2: {
          slug: 'beta', name: 'Beta', version: '1.0.0',
          bankSeconds: 150, lastTurnMillis: 100, meanTurnMillis: 100, ram: 256,
        },
      });

      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({args: ['--disable-gpu']});
        const ctx = await browser.newContext({viewport: {width: 1280, height: 900}});
        const page = await ctx.newPage();

        await page.goto(`${baseUrl}/arena/`, {waitUntil: 'domcontentloaded'});
        const vgcParent = page.locator('tr.battle-row[data-slot="vgc"]');
        const vgcSub = page.locator(`tr.season-detail-row[data-ladder-id="${vgcSettling.id}"]`);
        const advRow = page.locator(`tr[data-ladder-id="${adv.id}"]`);
        const svRow = page.locator(`tr[data-ladder-id="${sv.id}"]`);

        expect(await vgcParent.getAttribute('aria-expanded')).toBe('false');
        expect(await vgcSub.isVisible()).toBe(false);

        // 1. Settling VGC Reg M-C goes live -> auto-expands and shows LIVE pill without reload.
        arenaHandle.setLiveState({
          stale: false,
          updatedAt: nowSeconds,
          live: makeLive('vgc-0000101', vgcSettling.id, 'vgc', vgcSettling.format),
        });
        await page.waitForFunction(
          (id: string) => Boolean(document.querySelector(`tr[data-ladder-id="${id}"] a.live-pill`)),
          vgcSettling.id
        );
        expect(await vgcParent.getAttribute('aria-expanded')).toBe('true');
        expect(await vgcSub.isVisible()).toBe(true);
        expect(arenaHandle.getState().sseViewers.battles).toBe(0);

        // 2. Live battle moves to active ADV -> VGC auto-collapses, ADV gets LIVE pill.
        arenaHandle.setLiveState({
          stale: false,
          updatedAt: nowSeconds + 5,
          live: makeLive('gen3ou-0000201', adv.id, 'adv', 'gen3ou'),
        });
        await page.waitForFunction(
          (id: string) => Boolean(document.querySelector(`tr[data-ladder-id="${id}"] a.live-pill`)),
          adv.id
        );
        expect(await vgcParent.getAttribute('aria-expanded')).toBe('false');
        expect(await vgcSub.isVisible()).toBe(false);
        expect(await vgcSub.locator('a.live-pill').count()).toBe(0);
        expect(await advRow.locator('a.live-pill').count()).toBe(1);

        // 3. Manually expanding VGC stays open when the live battle moves to SV.
        await vgcParent.locator('td:nth-child(2)').click();
        expect(await vgcParent.getAttribute('aria-expanded')).toBe('true');
        arenaHandle.setLiveState({
          stale: false,
          updatedAt: nowSeconds + 10,
          live: makeLive('gen9ou-0000301', sv.id, 'sv', 'gen9ou'),
        });
        await page.waitForFunction(
          (id: string) => Boolean(document.querySelector(`tr[data-ladder-id="${id}"] a.live-pill`)),
          sv.id
        );
        expect(await vgcParent.getAttribute('aria-expanded')).toBe('true');
        expect(await vgcSub.isVisible()).toBe(true);
        expect(await svRow.locator('a.live-pill').count()).toBe(1);

        // 4. Restart banner syncs live in #topbar.
        arenaHandle.setLiveState({
          stale: false,
          restarting: true,
          updatedAt: nowSeconds + 15,
          live: undefined,
        });
        await page.waitForFunction(
          () => Boolean(document.querySelector('#topbar.restarting'))
        );

        // 5. On /arena/ladders/adv/, #ladder-live shows and hides live without reload.
        arenaHandle.setLiveState({stale: false, updatedAt: nowSeconds + 20, live: undefined});
        await page.goto(`${baseUrl}/arena/ladders/adv/`, {waitUntil: 'domcontentloaded'});
        const ladderLive = page.locator('#ladder-live');
        expect(await ladderLive.isVisible()).toBe(false);

        arenaHandle.setLiveState({
          stale: false,
          updatedAt: nowSeconds + 25,
          live: makeLive('gen3ou-0000202', adv.id, 'adv', 'gen3ou'),
        });
        await page.waitForFunction(() => {
          const el = document.getElementById('ladder-live');
          return Boolean(el && !el.classList.contains('hide') && el.textContent?.includes('Alpha'));
        });
        expect(await ladderLive.isVisible()).toBe(true);
        expect(await ladderLive.textContent()).toContain('Alpha vs. Beta');

        arenaHandle.setLiveState({stale: false, updatedAt: nowSeconds + 30, live: undefined});
        await page.waitForFunction(() => {
          const el = document.getElementById('ladder-live');
          return Boolean(el?.classList.contains('hide'));
        });
        expect(await ladderLive.isVisible()).toBe(false);

        await ctx.close();
      } finally {
        await browser?.close();
        arenaHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  }, 30_000);
});
