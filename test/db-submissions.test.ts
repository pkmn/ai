import {Teams} from '@pkmn/sim';

import * as database from '../db';
import {validateHarvestedTeams} from '../server/teams';
import {generateValidHarvestedTeams, generateValidVgcTeams} from '../tools/mock';

describe('ladder activation invariants', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = 'gen9championsvgc2026regmc'")
      .run();
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alpha: alpha.1
- name: Beta
  active: 2026
  arena:
    owners:
      beta: beta.2
- name: Gamma
  active: 2026
  arena:
    owners:
      gamma: gamma.3
- name: Delta
  active: 2026
  arena:
    owners:
      delta: delta.4
`, undefined, 1_760_000_000);
    for (const s of ['alpha', 'beta', 'gamma', 'delta']) {
      db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
    }
  });

  afterEach(() => {
    db.close();
  });

  test('validateHarvestedTeams rejects fewer than 2 teams, mirrors, or incomplete sets', () => {
    const rbyTeams = generateValidHarvestedTeams('gen1ou', 4);
    expect(() => validateHarvestedTeams([rbyTeams[0]], 'gen1ou')).toThrow(/at least 2/);
    expect(() => validateHarvestedTeams([rbyTeams[0], rbyTeams[0]], 'gen1ou'))
      .toThrow(/non-mirror/);
    expect(() => validateHarvestedTeams([rbyTeams[0], 'NotAPokemon\n- Tackle'], 'gen1ou'))
      .toThrow(/6 Pokémon/);
  });

  test('replaceLadderTeams rejects non-harvested ladders', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    expect(() => db.replaceLadderTeams('gen9randombattle20261109', packedRby, 1_760_000_010))
      .toThrow(/harvested/);
  });

  test('setLadderStatus blocks activating harvested ladders before teams are uploaded', () => {
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_020))
      .toThrow(/harvested teams have not been uploaded yet/);
  });

  test('setLadderStatus blocks activating ladders below minimum distinct entries', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_030))
      .toThrow(/requires at least 2 distinct active entries \(found 0\)/);
  });

  test('setLadderStatus blocks activating ladders without an active 1500-Elo anchor', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    for (const [idx, slug] of ['alpha', 'beta'].entries()) {
      const ag = db.getAgentBySlug(slug)!;
      const v = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_040,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_760_000_050});
    }
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_060))
      .toThrow(/no active 1500-Elo anchor/);
  });

  test('setLadderStatus activates harvested ladders once prerequisites pass', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    expect(db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020)).toBe(4);
    expect(db.countLadderTeams('gen1ou20261109')).toBe(4);
    expect(db.getLadderTeams('gen1ou20261109')).toEqual(packedRby);

    for (const [idx, slug] of ['alpha', 'beta'].entries()) {
      const ag = db.getAgentBySlug(slug)!;
      const v = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_040,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_760_000_050});
    }
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_000_070);
    expect(db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_080).status).toBe('active');
  });

  test('setLadderStatus rejects moving an active ladder back to upcoming', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const vAlpha = db.createSubmission({
      agentId: alpha.id,
      version: '1.0',
      package: 'bundle',
      url: 'https://example.com/a-1.0.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030,
    });
    const vBeta = db.createSubmission({
      agentId: beta.id,
      version: '1.0',
      package: 'bundle',
      url: 'https://example.com/b-1.0.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_031,
    });
    db.applySubmissionStatus({versionId: vAlpha.id, smokeStatus: 'passed', now: 1_760_000_040});
    db.applySubmissionStatus({versionId: vBeta.id, smokeStatus: 'passed', now: 1_760_000_041});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0', 1_760_000_050);
    db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_060);
    expect(() => db.setLadderStatus('gen1ou20261109', 'upcoming', 1_760_000_070))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "active" to "upcoming"/);
  });

  test('setLadderStatus blocks activating upcoming ladder while predecessor is settling', () => {
    db.rotateLadder({
      oldLadderId: 'gen1ou20261109',
      archivedName: 'RBY S1',
      next: {id: 'gen1ou20261201', name: 'RBY S2'},
      now: 1_760_000_080,
    });
    expect(() => db.setLadderStatus('gen1ou20261201', 'active', 1_760_000_090))
      .toThrow(/Slot "rby" still has settling ladder "gen1ou20261109"/);
  });

  test('parseLaddersYaml rejects overlapping live ladders in the same slot', () => {
    const overlappingYaml = [
      '- name: Reg M-C',
      '  slot: vgc',
      '  format: gen9championsvgc2026regmc',
      '  id: vgc-regmc',
      '  team: pools',
      '  teams: 20',
      '  status: settling',
      '- name: Reg M-D',
      '  slot: vgc',
      '  format: gen9championsvgc2026regmd',
      '  id: vgc-regmd',
      '  team: pools',
      '  teams: 20',
      '  status: active',
    ].join('\n');
    expect(() => database.parseLaddersYaml(overlappingYaml))
      .toThrow(/Multiple live ladders configured for slot "vgc"/);

    const allowedYaml = overlappingYaml.replace('status: active', 'status: upcoming');
    expect(database.parseLaddersYaml(allowedYaml)).toHaveLength(2);
  });

  test('setLadderStatus rejects moving a settling ladder back to active', () => {
    db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "settling" to "active"/);
  });

  test('setLadderStatus rejects moving a settling ladder back to upcoming', () => {
    db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'upcoming', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "settling" to "upcoming"/);
  });

  test('setLadderStatus rejects moving an archived ladder back to settling', () => {
    db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "archived" to "settling"/);
  });

  test('rotateLadder rejects reusing an archived ladder ID as a new target', () => {
    db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_080);
    expect(() => db.rotateLadder({
      oldLadderId: 'gen3ou20261109',
      archivedName: 'ADV S1',
      next: {id: 'gen1ou20261109'},
      now: 1_760_000_090,
    })).toThrow(/Cannot reuse archived ladder "gen1ou20261109"/);
  });

  const setupThreeEscalatingAlphaVersions = () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);

    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;

    const subB1 = db.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
      sha256: '9'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030,
    });
    db.applySubmissionStatus({versionId: subB1.id, smokeStatus: 'passed', now: 1_760_000_035});
    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', 1_760_000_040);

    const recordSeries = (idPrefix: string, p1: number, p2: number, baseTs: number) => {
      for (let i = 0; i < 110; i++) {
        const g1: 'W' | 'L' = i % 6 === 0 ? 'L' : 'W';
        const g2: 'W' | 'L' = i % 3 === 0 ? 'L' : 'W';
        const cat = g1 === 'W' && g2 === 'W' ? 'WW' : g1 === 'L' && g2 === 'L' ? 'LL' : 'WL';
        const seed = `1,2,3,${i}`;
        db.recordCompletedMatch({
          match: {
            id: `gen1ou-${idPrefix}-${i}`,
            ladderId: 'gen1ou20261109',
            p1VersionId: p1,
            p2VersionId: p2,
            seed,
            category: cat,
            games: [
              {
                gameNumber: 1,
                seed,
                outcome: g1,
                turns: 20,
                endReason: 'normal',
                p1: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
                p2: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
              },
              {
                gameNumber: 2,
                seed,
                outcome: g2,
                turns: 20,
                endReason: 'normal',
                p1: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
                p2: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
              },
            ],
            completedAt: baseTs + i,
          },
        });
      }
    };

    // Submit 3 escalating versions of alpha before setting alpha 1.0.0 as anchor -> 1.0.0 retires
    const alphaIds: number[] = [];
    for (const [idx, ver] of ['1.0.0', '1.5.0', '2.0.0'].entries()) {
      if (idx > 0) db.refundCooldown('alpha', 1_760_000_090 + idx * 500);
      const sub = db.createSubmission({
        agentId: alpha.id,
        version: ver,
        package: 'bundle',
        url: `https://github.com/pkmn/alpha-${ver}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100 + idx * 500,
      });
      db.applySubmissionStatus({
        versionId: sub.id,
        smokeStatus: 'passed',
        now: 1_760_000_110 + idx * 500,
      });
      if (idx === 0) {
        db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_115);
      }
      alphaIds.push(sub.id);
      const opp = idx === 0 ? subB1.id : alphaIds[idx - 1];
      recordSeries(`a${idx}`, sub.id, opp, 1_760_000_120 + idx * 500);
    }
  };

  test('setLadderAnchor reactivates a retired version as an active anchor', () => {
    setupThreeEscalatingAlphaVersions();

    const beforeAnchor = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(beforeAnchor.find(e => e.version === '1.0.0')?.role).toBe('retired');

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);
    const withAnchor = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(withAnchor.filter(e => e.role !== 'retired')).toHaveLength(3);
    expect(withAnchor.find(e => e.version === '2.0.0')?.role).toBe('champion');
    expect(withAnchor.find(e => e.version === '1.5.0')?.role).toBe('challenger');
    expect(withAnchor.find(e => e.version === '1.0.0')?.isAnchor).toBe(true);
    expect(withAnchor.find(e => e.version === '1.0.0')?.role).toBe('challenger');
  });

  test('unquarantineVersion restores champion alongside an active anchor', () => {
    setupThreeEscalatingAlphaVersions();
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);

    db.quarantineVersion('alpha', '2.0.0', 'Transient fault', 1_760_002_050);
    db.unquarantineVersion('alpha', '2.0.0', 1_760_002_060);
    const afterUnq = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha' && e.role !== 'retired');
    expect(afterUnq).toHaveLength(3);
  });

  test('setLadderAnchor trims former anchor owner back to two active versions', () => {
    setupThreeEscalatingAlphaVersions();
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);

    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', 1_760_002_100);
    const afterMove = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(afterMove.filter(e => e.role !== 'retired').map(e => e.version).sort()).toEqual([
      '1.5.0',
      '2.0.0',
    ]);
    expect(afterMove.find(e => e.version === '1.0.0')?.role).toBe('retired');
  });

  test('setLadderAnchor waives owner cooldown on the anchored ladder slot only', () => {
    const alpha = db.getAgentBySlug('alpha')!;
    const t0 = 1_760_000_050;
    const v1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '1'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9ou20261109'],
      now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});

    const before = new Map(
      db.evaluateLadderEligibility(alpha.id, t0 + 20).ladders.map(l => [l.ladderId, l])
    );
    expect(before.get('gen1ou20261109')?.canSubmit).toBe(false);
    expect(before.get('gen9ou20261109')?.canSubmit).toBe(false);

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 30);

    const after = new Map(
      db.evaluateLadderEligibility(alpha.id, t0 + 40).ladders.map(l => [l.ladderId, l])
    );
    expect(after.get('gen1ou20261109')?.canSubmit).toBe(true);
    expect(after.get('gen9ou20261109')?.canSubmit).toBe(false);
  });

  test('setLadderAnchor unblocks immediate re-upload while anchor is provisional', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const gamma = db.getAgentBySlug('gamma')!;
    const t0 = 1_760_000_050;

    const b1 = db.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
      sha256: '2'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0,
    });
    const g1 = db.createSubmission({
      agentId: gamma.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/gamma-1.0.0.tar.zst',
      sha256: '5'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 1,
    });
    db.applySubmissionStatus({versionId: b1.id, smokeStatus: 'passed', now: t0 + 5});
    db.applySubmissionStatus({versionId: g1.id, smokeStatus: 'passed', now: t0 + 6});
    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', t0 + 10);
    db.setLadderStatus('gen1ou20261109', 'active', t0 + 15);

    const a1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '3'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 20,
    });
    db.applySubmissionStatus({versionId: a1.id, smokeStatus: 'passed', now: t0 + 25});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 30);

    const eligAfterAnchor = db.evaluateLadderEligibility(alpha.id, t0 + 35)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(eligAfterAnchor.canSubmit).toBe(true);

    const a2 = db.createSubmission({
      agentId: alpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.1.0.tar.zst',
      sha256: '4'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 40,
    });
    db.applySubmissionStatus({versionId: a2.id, smokeStatus: 'passed', now: t0 + 45});

    const eligAfterSecond = db.evaluateLadderEligibility(alpha.id, t0 + 50)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(eligAfterSecond.canSubmit).toBe(false);
    expect(eligAfterSecond.reason).toContain('14-day cooldown');
  });

  test('setLadderAnchor does not re-waive cooldown when re-applied to existing anchor', () => {
    const alpha = db.getAgentBySlug('alpha')!;
    const t0 = 1_760_000_050;
    const v1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '1'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 20);

    const v2 = db.createSubmission({
      agentId: alpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.1.0.tar.zst',
      sha256: '2'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 30,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 40});

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 50);

    const elig = db.evaluateLadderEligibility(alpha.id, t0 + 60)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(elig.canSubmit).toBe(false);
    expect(elig.reason).toContain('14-day cooldown');
  });

  test('setLadderStatus activates pools ladders once 4 distinct rosters exist', () => {
    const vgcAgents = ['alpha', 'beta', 'gamma', 'delta'];
    for (let i = 0; i < 3; i++) {
      const agent = db.getAgentBySlug(vgcAgents[i])!;
      const packedVgc = generateValidVgcTeams(20, i).map(p => Teams.pack(Teams.import(p)));
      const sub = db.createSubmission({
        agentId: agent.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: `https://github.com/pkmn/${vgcAgents[i]}-vgc.tar.zst`,
        sha256: String(i + 5).repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: packedVgc},
        now: 1_762_000_000,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_762_000_010});
    }
    db.setLadderAnchor('gen9championsvgc2026regmc', 'alpha', '1.0.0-vgc', 1_762_000_020);
    expect(() => db.setLadderStatus('gen9championsvgc2026regmc', 'active', 1_762_000_030))
      .toThrow(/requires at least 4 distinct active entries \(found 3\)/);

    const delta = db.getAgentBySlug('delta')!;
    const deltaSub = db.createSubmission({
      agentId: delta.id,
      version: '1.0.0-vgc',
      package: 'bundle',
      url: 'https://github.com/pkmn/delta-vgc.tar.zst',
      sha256: '8'.repeat(64),
      ladderIds: ['gen9championsvgc2026regmc'],
      teamsByLadder: {
        gen9championsvgc2026regmc: generateValidVgcTeams(20, 3)
          .map(p => Teams.pack(Teams.import(p))),
      },
      now: 1_762_000_040,
    });
    db.applySubmissionStatus({versionId: deltaSub.id, smokeStatus: 'passed', now: 1_762_000_050});
    expect(db.setLadderStatus('gen9championsvgc2026regmc', 'active', 1_762_000_060).status)
      .toBe('active');
  });
});

describe('quarantine invariants', () => {
  let db: database.Database;
  let versionIds: number[];

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: upcoming
  min: 2
`, 1_760_000_000);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      a: a.1
- name: Beta
  active: 2026
  arena:
    owners:
      b: b.2
- name: Gamma
  active: 2026
  arena:
    owners:
      c: c.3
`, undefined, 1_760_000_000);
    for (const s of ['alpha', 'beta', 'gamma']) {
      db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
    }

    versionIds = ['alpha', 'beta', 'gamma'].map((slug, idx) => {
      const ag = db.getAgentBySlug(slug)!;
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen9randombattle'],
        now: 1_760_000_010 + idx,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_000_020});
      return sub.id;
    });
    db.setLadderAnchor('gen9randombattle', 'gamma', '1.0.0', 1_760_000_025);
    db.setLadderStatus('gen9randombattle', 'active', 1_760_000_030);

    let mSeq = 1;
    for (const [i, j] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      for (let k = 0; k < 60; k++) {
        db.recordCompletedMatch({
          match: {
            id: `rand-${mSeq++}`,
            ladderId: 'gen9randombattle',
            p1VersionId: versionIds[i],
            p2VersionId: versionIds[j],
            seed: '1,2,3,4',
            category: k < 40 ? 'WW' : 'WL',
            games: [
              {
                gameNumber: 1,
                seed: '1,2,3,4',
                outcome: 'W',
                turns: 10,
                endReason: 'normal',
                p1: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
                p2: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
              },
              {
                gameNumber: 2,
                seed: '1,2,3,4',
                outcome: k < 40 ? 'W' : 'L',
                turns: 10,
                endReason: 'normal',
                p1: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
                p2: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
              },
            ],
            completedAt: 1_760_001_000 + mSeq,
          },
        });
      }
    }
  });

  afterEach(() => {
    db.close();
  });

  test('quarantineVersion re-densifies active leaderboard ranks immediately', () => {
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'gamma')?.rankCurrent
    ).toBe(3);
    db.quarantineVersion('beta', '1.0.0', 'Timeout loop', 1_760_002_000);
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'gamma')?.rankCurrent
    ).toBe(2);
  });

  test('unquarantineVersion rejects pending or failed versions', () => {
    db.refundCooldown('alpha', 1_760_002_005);
    const agAlpha = db.getAgentBySlug('alpha')!;
    const pendingSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-110.tar.zst',
      sha256: '9'.repeat(64),
      ladderIds: ['gen9randombattle'],
      now: 1_760_002_010,
    });
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_020))
      .toThrow(/not quarantined/);

    db.applySubmissionStatus({
      versionId: pendingSub.id,
      smokeStatus: 'failed',
      smokeError: 'Bad archive',
      now: 1_760_002_025,
    });
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_030))
      .toThrow(/not quarantined/);
    expect(() => db.quarantineVersion('alpha', '1.1.0', 'Cannot quarantine failed', 1_760_002_035))
      .toThrow(/Invalid submission status transition/);

    // Quarantining a staged (unactivated) version still blocks unquarantine.
    const stagedSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-110-r2.tar.zst',
      sha256: '8'.repeat(64),
      ladderIds: ['gen9randombattle'],
      now: 1_760_002_036,
    });
    db.applySubmissionStatus({
      versionId: stagedSub.id,
      smokeStatus: 'staged',
      now: 1_760_002_037,
    });
    db.quarantineVersion('alpha', '1.1.0', 'Manual quarantine of staged version', 1_760_002_038);
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_040))
      .toThrow(/never passed diagnostic testing/);
  });

  test('applySubmissionStatus rejects regressions from passed to failed', () => {
    expect(() =>
      db.applySubmissionStatus({
        versionId: versionIds[0],
        smokeStatus: 'failed',
        smokeError: 'Late bogus fail',
        now: 1_760_002_050,
      })).toThrow(/Invalid submission status transition/);
  });

  test('disabling a removed project retires its active ladder entries', () => {
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'alpha')?.rankCurrent
    ).toBe(1);
    db.syncProjectsFromYaml(`
- name: Beta
  active: 2026
  arena:
    owners:
      b: b.2
- name: Gamma
  active: 2026
  arena:
    owners:
      c: c.3
`, undefined, 1_760_002_100);
    const entries = db.getLeaderboardEntries('gen9randombattle');
    expect(entries.find(e => e.agentSlug === 'alpha')?.role).toBe('retired');
    expect(entries.find(e => e.agentSlug === 'alpha')?.rankCurrent).toBeUndefined();
    expect(entries.find(e => e.agentSlug === 'beta')?.rankCurrent).toBe(1);
  });

  test('archiving a ladder closes open Top-K reign clocks', () => {
    const beforeRow = db.db.prepare(
      'SELECT top1_entered_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {top1_entered_at: number | null};
    expect(beforeRow.top1_entered_at).not.toBeNull();

    db.setLadderStatus('gen9randombattle', 'archived', 1_760_004_000);
    const afterRow = db.db.prepare(
      'SELECT top1_entered_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {top1_entered_at: number | null};
    expect(afterRow.top1_entered_at).toBeNull();
  });

  test('archiving a ladder credits full wall-clock reign since last match', () => {
    const lastRand = (db.db.prepare(
      'SELECT MAX(completed_at) AS ts FROM matches WHERE ladder_id = ?'
    ).get('gen9randombattle') as {ts: number}).ts;
    const beforeRow = db.db.prepare(
      'SELECT top1_total_seconds FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {top1_total_seconds: number};

    db.setLadderStatus('gen9randombattle', 'archived', lastRand + 14_400);
    const afterRow = db.db.prepare(
      'SELECT top1_entered_at, top1_total_seconds ' +
      'FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {
      top1_entered_at: number | null;
      top1_total_seconds: number;
    };
    expect(afterRow.top1_entered_at).toBeNull();
    expect(afterRow.top1_total_seconds).toBe(beforeRow.top1_total_seconds + 14_400);
  });

  test('unquarantineVersion restores quarantined ladder ranks', () => {
    db.quarantineVersion('beta', '1.0.0', 'Timeout loop', 1_760_002_000);
    db.unquarantineVersion('beta', '1.0.0', 1_760_002_040);
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'beta')?.rankCurrent
    ).toBe(2);
  });

  test('unquarantineVersion restores scheduled tournament entrants', () => {
    db.refundCooldown('alpha', 1_760_002_005);
    const agAlpha = db.getAgentBySlug('alpha')!;
    db.upsertTournament({
      id: '9',
      name: 'Tour 9',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_770_000_000,
      status: 'scheduled',
      gamesPerMatchup: 8,
      parallelTables: 4,
      hardware: 'L4',
    });
    const tourSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '2.0.0-oci',
      package: 'oci',
      url: 'ghcr.io/pkmn/alpha:2.0.0',
      sha256: '8'.repeat(64),
      ladderIds: [],
      tournamentIds: ['9'],
      now: 1_760_003_000,
    });
    db.applySubmissionStatus({versionId: tourSub.id, smokeStatus: 'passed', now: 1_760_003_010});
    expect(db.getTournamentEntrants('9')).toHaveLength(1);

    db.quarantineVersion('alpha', '2.0.0-oci', 'Spot check', 1_760_003_020);
    expect(db.getTournamentEntrants('9')).toHaveLength(0);

    db.unquarantineVersion('alpha', '2.0.0-oci', 1_760_003_030);
    expect(db.getTournamentEntrants('9')).toHaveLength(1);
  });

  test('archived ladders freeze ranks against rating recomputation, anchors, or new matches',
    () => {
      db.setLadderStatus('gen9randombattle', 'archived', 1_760_004_000);
      db.recomputeLadderRatings('gen9randombattle', 1_760_004_100);
      const frozen = db.getLeaderboardEntries('gen9randombattle');
      expect(frozen.find(e => e.agentSlug === 'alpha')?.rankCurrent).toBe(1);
      expect(frozen.every(e => e.role === 'retired')).toBe(true);
      expect(() => db.setLadderAnchor('gen9randombattle', 'alpha', '1.0.0', 1_760_004_200))
        .toThrow(/archived/);
      expect(() => db.recordCompletedMatch({
        match: {
          id: 'rand-late',
          ladderId: 'gen9randombattle',
          p1VersionId: versionIds[0],
          p2VersionId: versionIds[1],
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 5,
              endReason: 'normal',
              p1: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
            },
            {
              gameNumber: 2,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 5,
              endReason: 'normal',
              p1: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 64, bankSeconds: 100, meanTurnMillis: 50},
            },
          ],
          completedAt: 1_760_004_300,
        },
      })).toThrow(/archived/);
    });
});

describe('diagnostic version pruning', () => {
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
`;

  function makeDiag(opts: {
    ladderId?: string;
    tournamentId?: string;
    battleLog?: string;
    p1Stderr?: string;
    p2Stderr?: string;
  }): database.SmokeDiagnosticInput {
    return {
      ladderId: opts.ladderId,
      tournamentId: opts.tournamentId,
      format: opts.tournamentId ? 'gen9ou' : 'gen1ou',
      turns: 5,
      endReason: 'crash',
      durationMillis: 1200,
      battleLog: opts.battleLog ?? '|turn|1\n',
      p1Stderr: opts.p1Stderr,
      p2Stderr: opts.p2Stderr,
      infoStatus: 'full',
    };
  }

  function setupDb(now = 1_760_000_000) {
    const db = new database.Database(':memory:', {now});
    db.syncLadders(undefined, now);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    db.syncProjectsFromYaml(sampleProjects, undefined, now);
    db.setAgentLadders('alpha', ['rby'], now);
    db.setUnlimitedSmokeTests('alpha', true, now);
    const alpha = db.getAgentBySlug('alpha')!;
    return {db, alpha, now};
  }

  test('prunes failed ladder versions beyond retention cap with cascading diagnostics', () => {
    const {db, alpha, now} = setupDb();
    try {
      const ids: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i}`,
          package: 'bundle',
          url: `https://example.com/v${i}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: `crash ${i}`,
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109', p1Stderr: `err ${i}`})],
          now: now + i * 60 + 10,
        });
        ids.push(v.id);
      }

      const remaining = db.getVersionsForAgent(alpha.id);
      expect(remaining.map(v => v.id)).toEqual(
        ids.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );
      expect(db.getSmokeDiagnosticsForVersion(ids[0])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[1])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[ids.length - 1])).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('prunes discarded staged ladder versions beyond retention cap', () => {
    const {db, alpha, now} = setupDb();
    try {
      const ids: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.1.${i}`,
          package: 'bundle',
          url: `https://example.com/s${i}.tar.zst`,
          sha256: 'b'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'staged',
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109'})],
          now: now + i * 60 + 10,
        });
        db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
        ids.push(v.id);
      }

      const remaining = db.getVersionsForAgent(alpha.id);
      expect(remaining.map(v => v.id)).toEqual(
        ids.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );
      expect(db.getSmokeDiagnosticsForVersion(ids[0])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[1])).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('preserves passed versions when pruning old failed ladder attempts', () => {
    const {db, alpha, now} = setupDb();
    try {
      const passed = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/1.0.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: passed.id,
        smokeStatus: 'passed',
        diagnostics: [makeDiag({ladderId: 'gen1ou20261109', battleLog: '|turn|9\n'})],
        now: now + 20,
      });
      db.refundCooldown('alpha', now + 30);

      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.1.${i}`,
          package: 'bundle',
          url: `https://example.com/f${i}.tar.zst`,
          sha256: 'd'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + 100 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'oom',
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109'})],
          now: now + 100 + i * 60 + 10,
        });
      }

      expect(db.getVersionById(passed.id)?.smokeStatus).toBe('passed');
      expect(db.getSmokeDiagnosticsForVersion(passed.id)).toHaveLength(1);
      const failed = db.getVersionsForAgent(alpha.id).filter(v => v.smokeStatus === 'failed');
      expect(failed).toHaveLength(database.MAX_RETAINED_FAILED_VERSIONS);
    } finally {
      db.close();
    }
  });

  test('prunes failed tournament attempts independently of failed ladder attempts', () => {
    const {db, alpha, now} = setupDb();
    try {
      db.upsertTournament({
        id: 't-prune-1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 2,
        hardware: 'test',
        status: 'scheduled',
        startsAt: now + 7 * 86_400,
      });

      const ladderIds: number[] = [];
      for (let i = 1; i <= database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.0.${i}`,
          package: 'bundle',
          url: `https://example.com/l${i}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'ladder fail',
          now: now + i * 60 + 10,
        });
        ladderIds.push(v.id);
      }

      const tourneyIds: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `2.0.${i}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:t${i}`,
          sha256: 'b'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t-prune-1'],
          now: now + 1_000 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'tourney fail',
          now: now + 1_000 + i * 60 + 10,
        });
        tourneyIds.push(v.id);
      }

      const versions = db.getVersionsForAgent(alpha.id);
      expect(versions.filter(v => v.ladders.length > 0).map(v => v.id)).toEqual(
        [...ladderIds].reverse()
      );
      expect(versions.filter(v => v.tournaments.length > 0).map(v => v.id)).toEqual(
        tourneyIds.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );

      db.setUnlimitedSmokeTests('alpha', false, now + 2_000);
      const ladderStatus = db.computeAgentSubmissionStatus(alpha.id, now + 2_010);
      expect(ladderStatus.canSubmit).toBe(false);
      expect(ladderStatus.reason).toContain('Failed diagnostic test limit reached');
    } finally {
      db.close();
    }
  });

  test('retains newly discarded older tournament version when newer failures fill cap', () => {
    const {db, alpha, now} = setupDb();
    try {
      for (const id of ['t-old', 't-new']) {
        db.upsertTournament({
          id,
          name: `Tournament ${id}`,
          format: 'gen9ou',
          version: '0.11.0',
          gamesPerMatchup: 2,
          parallelTables: 2,
          hardware: 'test',
          status: 'scheduled',
          startsAt: now + 7 * 86_400,
        });
      }

      const olderStaged = db.createSubmission({
        agentId: alpha.id,
        version: '0.9.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:old',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-old'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: olderStaged.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag({tournamentId: 't-old'})],
        now: now + 20,
      });

      const newerFailedIds: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.0.${i}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:new${i}`,
          sha256: 'b'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t-new'],
          now: now + 100 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'crash',
          now: now + 100 + i * 60 + 10,
        });
        newerFailedIds.push(v.id);
      }

      const discarded = db.discardStagedVersion({versionId: olderStaged.id, agentId: alpha.id});
      expect(discarded.id).toBe(olderStaged.id);
      expect(discarded.smokeStatus).toBe('discarded');

      const remainingIds = db.getVersionsForAgent(alpha.id).map(v => v.id);
      expect(remainingIds).toHaveLength(database.MAX_RETAINED_FAILED_VERSIONS);
      expect(remainingIds).toContain(olderStaged.id);
      expect(remainingIds).not.toContain(newerFailedIds[0]);
      expect(remainingIds).toContain(newerFailedIds[newerFailedIds.length - 1]);
    } finally {
      db.close();
    }
  });

  test('getVersionsForAgent smoke diagnostic summaries detect empty vs non-empty logs', () => {
    const {db, alpha, now} = setupDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '0.5.0',
        package: 'bundle',
        url: 'https://example.com/0.5.0.tar.zst',
        sha256: 'e'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'staged',
        diagnostics: [
          makeDiag({ladderId: 'gen1ou20261109', battleLog: '', p1Stderr: undefined, p2Stderr: ''}),
          makeDiag({
            ladderId: 'gen1ou20261109',
            battleLog: '|turn|1\n',
            p1Stderr: 'p1 warn',
            p2Stderr: undefined,
          }),
        ],
        now: now + 20,
      });

      const summaries = db.getVersionsForAgent(alpha.id).find(h => h.id === v.id)!.diagnostics!;
      expect(summaries).toHaveLength(2);
      expect(summaries[0]).toMatchObject({
        hasLog: false,
        hasStderr: false,
      });
      expect(summaries[1]).toMatchObject({
        hasLog: true,
        hasStderr: true,
      });
    } finally {
      db.close();
    }
  });
});

describe('saved pool team wiping', () => {
  const VGC_ID = 'gen9championsvgc2026regmc';
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
- name: Beta
  arena:
    owners:
      dev2: '1002'
`;

  function setupPoolDb(now = 1_760_000_000) {
    const db = new database.Database(':memory:', {now});
    db.syncLadders(undefined, now);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    db.syncProjectsFromYaml(sampleProjects, undefined, now);
    db.setAgentLadders('alpha', ['vgc'], now);
    db.setAgentLadders('beta', ['vgc'], now);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    return {db, alpha, beta, now};
  }

  function sampleTeams(prefix: string, count = 20): string[] {
    return Array.from({length: count}, (_, i) => `${prefix}Team${i + 1}|`);
  }

  test('wipes saved teams on an upcoming pools ladder without touching other projects', () => {
    const {db, alpha, beta, now} = setupPoolDb();
    try {
      db.replaceSavedTeams(VGC_ID, alpha.id, sampleTeams('A', 20), now);
      db.replaceSavedTeams(VGC_ID, beta.id, sampleTeams('B', 20), now);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);

      const res = db.wipeSavedTeams('alpha', VGC_ID);
      expect(res).toEqual({
        agentId: alpha.id,
        agentSlug: 'alpha',
        ladderId: VGC_ID,
        ladderName: 'Reg M-C',
        wipedCount: 20,
      });
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toEqual([]);
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();
      expect(db.getTeamsForAgentLadder(VGC_ID, beta.id, 'saved')).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  test('allows wiping saved teams after discarding a staged version on an upcoming ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/a-0.1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'staged', now: now + 10});
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toHaveLength(20);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);

      const res = db.wipeSavedTeams('alpha', VGC_ID);
      expect(res.wipedCount).toBe(20);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams on non-upcoming pools ladders', () => {
    for (const status of ['active', 'settling', 'archived'] as const) {
      const {db, alpha, now} = setupPoolDb();
      try {
        db.replaceSavedTeams(VGC_ID, alpha.id, sampleTeams('A', 5), now);
        db.db.prepare('UPDATE ladders SET status = ? WHERE id = ?').run(status, VGC_ID);
        expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

        let caught: {status?: number} | undefined;
        try {
          db.wipeSavedTeams('alpha', VGC_ID);
        } catch (err) {
          caught = err as {status?: number};
        }
        expect(caught?.status).toBe(409);
        expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toHaveLength(5);
      } finally {
        db.close();
      }
    }
  });

  test('rejects wiping saved teams while a pending submission targets the ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/a-0.1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'pending')).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  test('rejects wiping active pool teams until the unplayed version is wiped first', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: now + 10});
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'active')).toHaveLength(20);

      db.wipeVersion(v.id, now + 20);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);
      expect(db.wipeSavedTeams('alpha', VGC_ID).wipedCount).toBe(20);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams when an unplayed version is enrolled on the ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: now + 10});
      db.db.prepare(
        "UPDATE agent_ladder_teams SET status = 'saved' WHERE agent_id = ? AND ladder_id = ?"
      ).run(alpha.id, VGC_ID);
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams for unknown targets, non-pools ladders, or empty pools', () => {
    const {db} = setupPoolDb();
    try {
      const expectStatus = (fn: () => void, expected: number) => {
        let caught: {status?: number} | undefined;
        try {
          fn();
        } catch (err) {
          caught = err as {status?: number};
        }
        expect(caught?.status).toBe(expected);
      };

      expectStatus(() => db.wipeSavedTeams('missing', VGC_ID), 404);
      expectStatus(() => db.wipeSavedTeams('alpha', 'missing-ladder'), 404);
      expectStatus(() => db.wipeSavedTeams('alpha', 'gen1ou20261109'), 400);
      expectStatus(() => db.wipeSavedTeams('alpha', VGC_ID), 404);
    } finally {
      db.close();
    }
  });
});

describe('getSubmissionAdminSummary', () => {
  const setupSummaryDb = (baseNow = 1_760_100_000) => {
    const db = new database.Database(':memory:', {now: baseNow});
    db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: upcoming
- name: ADV
  format: gen3ou
  id: gen3ou20261109
  team: harvested
  status: upcoming
`, baseNow);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
- name: Beta
  active: 2026
  arena:
    owners:
      bob: bob.10002
- name: Gamma
  active: 2026
  arena:
    owners:
      carol: carol.10003
`, undefined, baseNow);
    db.setAgentLadders('alpha', ['rby', 'adv'], baseNow);
    db.setAgentLadders('beta', ['rby', 'adv'], baseNow);
    db.setAgentLadders('gamma', ['rby'], baseNow);
    return {
      db,
      now: baseNow,
      alpha: db.getAgentBySlug('alpha')!,
      beta: db.getAgentBySlug('beta')!,
      gamma: db.getAgentBySlug('gamma')!,
    };
  };

  const makeDiag = (ladderId: string, format: string): database.SmokeDiagnosticInput => ({
    ladderId,
    format,
    turns: 4,
    endReason: 'win',
    durationMillis: 1200,
    battleLog: '|turn|1\n|win|Agent',
    infoStatus: 'full',
  });

  test('returns zero counts on an empty database', () => {
    const {db, now} = setupSummaryDb();
    try {
      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 0,
        smokeRuns24h: 0,
        smokePassed24h: 0,
        smokeFailed24h: 0,
        smokeDiscarded24h: 0,
        activated24h: 0,
        diagnosticGames24h: 0,
        pendingCount: 0,
        stagedCount: 0,
        totalActivated: 0,
        recentRuns: [],
        recentActivated: [],
      });
    } finally {
      db.close();
    }
  });

  test('summarizes rolling 24h submission activity across statuses', () => {
    const {db, now, alpha, beta, gamma} = setupSummaryDb();
    try {
      // Older (>24h) activated submission: counts only toward totalActivated.
      const oldPassed = db.createSubmission({
        agentId: alpha.id,
        version: '0.9.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-0.9.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 48 * 3600,
      });
      db.applySubmissionStatus({
        versionId: oldPassed.id,
        smokeStatus: 'passed',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 48 * 3600 + 30,
      });
      db.refundCooldown('alpha', now - 24 * 3600);

      // Queued >24h ago but smoke-tested within 24h (staged): counts in smokeRuns24h + stagedCount.
      const delayedStaged = db.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 30 * 3600,
      });
      db.applySubmissionStatus({
        versionId: delayedStaged.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 3600,
      });

      // Recent unpack failure without diagnostic rows: counts in submitted24h + smokeFailed24h.
      const unpackFail = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-rc1',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0-rc1.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 4 * 3600,
      });
      db.applySubmissionStatus({
        versionId: unpackFail.id,
        smokeStatus: 'failed',
        smokeError: 'Checksum mismatch',
        now: now - 4 * 3600 + 20,
      });

      // Recent multi-format run that passed then was discarded by owner.
      const discarded = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-rc2',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0-rc2.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: now - 3 * 3600,
      });
      db.applySubmissionStatus({
        versionId: discarded.id,
        smokeStatus: 'staged',
        diagnostics: [
          makeDiag('gen1ou20261109', 'gen1ou'),
          makeDiag('gen3ou20261109', 'gen3ou'),
        ],
        now: now - 3 * 3600 + 25,
      });
      db.discardStagedVersion({versionId: discarded.id, agentId: alpha.id});

      // Recent submission that passed smoke test then activated.
      const activated = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'e'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 2 * 3600,
      });
      db.applySubmissionStatus({
        versionId: activated.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 2 * 3600 + 30,
      });
      db.activateStagedVersion({versionId: activated.id, agentId: alpha.id, now: now - 3600});

      // Recent pending submission awaiting smoke testing.
      db.createSubmission({
        agentId: gamma.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/gamma-0.1.0.tar.zst',
        sha256: 'f'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 600,
      });

      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 4,
        smokeRuns24h: 4,
        smokePassed24h: 3,
        smokeFailed24h: 1,
        smokeDiscarded24h: 1,
        activated24h: 1,
        diagnosticGames24h: 4,
        pendingCount: 1,
        stagedCount: 1,
        totalActivated: 2,
        recentRuns: [
          {agentName: 'Beta', version: '1.0.0', smokeStatus: 'staged'},
          {agentName: 'Alpha', version: '1.0.0', smokeStatus: 'passed'},
          {agentName: 'Alpha', version: '1.0.0-rc2', smokeStatus: 'discarded'},
          {agentName: 'Alpha', version: '1.0.0-rc1', smokeStatus: 'failed'},
        ],
        recentActivated: [
          {agentName: 'Alpha', version: '1.0.0'},
        ],
      });
    } finally {
      db.close();
    }
  });

  test('counts recent activations separately from older smoke runs', () => {
    const {db, now, alpha} = setupSummaryDb();
    try {
      const stagedOld = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 30 * 3600,
      });
      db.applySubmissionStatus({
        versionId: stagedOld.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 29 * 3600,
      });
      db.activateStagedVersion({versionId: stagedOld.id, agentId: alpha.id, now: now - 1800});

      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 0,
        smokeRuns24h: 0,
        smokePassed24h: 0,
        smokeFailed24h: 0,
        smokeDiscarded24h: 0,
        activated24h: 1,
        diagnosticGames24h: 0,
        pendingCount: 0,
        stagedCount: 0,
        totalActivated: 1,
        recentRuns: [],
        recentActivated: [
          {agentName: 'Alpha', version: '1.0.0'},
        ],
      });
    } finally {
      db.close();
    }
  });

  test('excludes manually quarantined pending versions from 24h smoke run totals', () => {
    const {db, now, alpha} = setupSummaryDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 600,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'quarantined',
        smokeError: 'Blocked before smoke test',
        now: now - 300,
      });

      const summary = db.getSubmissionAdminSummary(now);
      expect(summary.submitted24h).toBe(1);
      expect(summary.smokeRuns24h).toBe(0);
      expect(summary.smokePassed24h).toBe(0);
      expect(summary.smokeFailed24h).toBe(0);
    } finally {
      db.close();
    }
  });
});
