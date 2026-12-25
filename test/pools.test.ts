import {Database} from '../db';
import * as arena from '../server/arena';
import * as teams from '../server/teams';
import * as teamMetric from '../teams';
import * as mock from '../tools/mock';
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
              category: 'WL',
              games: [
                {
                  gameNumber: 1,
                  seed: '1,2,3,4',
                  outcome: 'W',
                  turns: 10,
                  endReason: 'win',
                  p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
                  p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
                },
                {
                  gameNumber: 2,
                  seed: '1,2,3,4',
                  outcome: 'L',
                  turns: 10,
                  endReason: 'win',
                  p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
                  p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
                },
              ],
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
