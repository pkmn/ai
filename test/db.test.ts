import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as database from '../db';
import * as arena from '../server/arena';
import * as ratings from '../server/ratings';
import * as smogon from '../server/smogon';
import {hashTeam} from '../server/teams';
import {root, validateAgentName, validateVersion} from '../static/util';

import {
  PRE_0041_MATCHES_SQL,
  compareDatabaseSchemas,
  restoreLegacyAgentStreakCols,
  restorePre0041LaddersSchema,
  restorePreWeightSchema,
} from './schema-helpers';

describe('competitor saved teams lifecycle', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen9championsvgc2026regmc'")
      .run();
    db.syncProjectsFromYaml(`
      - name: 0 ERROR
        active: 2026
        arena:
          owners:
            pre: pre.10544
    `, undefined, 1_760_000_000);
    db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
  });

  afterEach(() => {
    db.close();
  });

  test('replaces or clears saved teams on a pools ladder', () => {
    const agent = db.getAgentBySlug('0-error')!;
    db.replaceSavedTeams(
      'gen9championsvgc2026regmc',
      agent.id,
      ['t1', 't2', 't3'],
      1_760_000_010
    );
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([
      't1', 't2', 't3',
    ]);

    db.clearSavedTeams('gen9championsvgc2026regmc', agent.id);
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([]);
  });

  test('promotes saved teams to pending on submission then purges on smoke failure', () => {
    const agent = db.getAgentBySlug('0-error')!;
    const dev = db.getDeveloperByGitHub('pre')!;
    db.replaceSavedTeams('gen9championsvgc2026regmc', agent.id, ['s1', 's2'], 1_760_000_020);

    const created = db.createSubmission({
      agentId: agent.id,
      developerId: dev.id,
      version: '1.0.0',
      package: 'oci',
      url: 'ghcr.io/pkmn/0-error:1.0.0',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: ['p1', 'p2', 'p3']},
      now: 1_760_000_030,
    });

    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([]);
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'pending')).toEqual([
      'p1', 'p2', 'p3',
    ]);

    db.applySubmissionStatus({
      versionId: created.id,
      smokeStatus: 'failed',
      smokeError: 'boom',
      now: 1_760_000_040,
    });
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id)).toEqual([]);
  });
});

describe('ladders configuration', () => {
  test('syncs canonical config/ladders.yml with inferred slots', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      expect(db.getActiveLadders()).toHaveLength(5);
      expect(db.getLadder('gen9championsvgc2026regmc')).toMatchObject({
        id: 'gen9championsvgc2026regmc',
        slot: 'vgc',
        name: 'Reg M-C',
        format: 'gen9championsvgc2026regmc',
        version: '0.11.0',
        team: 'pools',
        min: 4,
        discord: '1564121375558340768',
        status: 'archived',
      });
      expect(db.getCurrentLadders().map(l => ({
        id: l.id,
        slot: l.slot,
        name: l.name,
        format: l.format,
        version: l.version,
        team: l.team,
        min: l.min,
        discord: l.discord,
        status: l.status,
      }))).toEqual([
        {
          id: 'gen1ou20261109',
          slot: 'rby',
          name: 'RBY',
          format: 'gen1ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563716887131459685',
          status: 'active',
        },
        {
          id: 'gen3ou20261109',
          slot: 'adv',
          name: 'ADV',
          format: 'gen3ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563717163481825472',
          status: 'active',
        },
        {
          id: 'gen9ou20261109',
          slot: 'sv',
          name: 'SV',
          format: 'gen9ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563717708720377977',
          status: 'active',
        },
        {
          id: 'gen9randombattle20261109',
          slot: 'rand',
          name: 'RAND',
          format: 'gen9randombattle',
          version: '0.11.0',
          team: 'random',
          min: 2,
          discord: '1563718027994992752',
          status: 'active',
        },
        {
          id: 'gen9championsvgc2026regmd',
          slot: 'vgc',
          name: 'Reg M-D',
          format: 'gen9championsvgc2026regmd',
          version: '0.11.3',
          team: 'pools',
          min: 4,
          discord: '1564121375558340768',
          status: 'active',
        },
      ]);
    } finally {
      db.close();
    }
  });

  test('rejects pools ladders missing a positive teams count', () => {
    expect(() => database.parseLaddersYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
`)).toThrow(/must specify a positive teams count/);
  });

  test('derives minimum active agents strictly from team mode (4 for pools, 2 otherwise)', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  teams: 20
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
- name: RAND
  format: gen9randombattle
  id: gen9randombattle20261109
  team: random
  status: active
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')?.min).toBe(4);
      expect(db.getLadder('gen1ou20261109')?.min).toBe(2);
      expect(db.getLadder('gen9randombattle20261109')?.min).toBe(2);
    } finally {
      db.close();
    }
  });

  test('rejects multiple current ladders sharing the same slot', () => {
    expect(() => database.parseLaddersYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  teams: 20
- name: VGC
  format: gen9championsvgc2026regmd
  version: '0.11.0'
  id: gen9championsvgc2026regmd
  team: pools
  status: active
  teams: 20
`)).toThrow(/Multiple current ladders configured for slot "vgc"/);
  });

  test('infers slot from format or explicit slot for bare ruleset names', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: Reg M-C
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  status: settling
  teams: 20
- name: Reg M-D
  slot: vgc
  format: gen9championsvgc2026regmd
  id: gen9championsvgc2026regmd
  team: pools
  status: upcoming
  teams: 20
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')?.slot).toBe('vgc');
      expect(db.getLadder('gen9championsvgc2026regmc')?.name).toBe('Reg M-C');
      expect(db.getLadder('gen9championsvgc2026regmd')?.slot).toBe('vgc');
      expect(db.getLadder('gen9championsvgc2026regmd')?.name).toBe('Reg M-D');
    } finally {
      db.close();
    }
  });

  test('formatLadderFullName prefixes bare ruleset names with uppercase slot', () => {
    expect(database.formatLadderFullName({slot: 'vgc', name: 'Reg M-C'})).toBe('VGC (Reg M-C)');
    expect(database.formatLadderFullName({slot: 'vgc', name: 'VGC'})).toBe('VGC');
    expect(database.formatLadderFullName({slot: 'vgc', name: 'VGC (Reg M-C)'}))
      .toBe('VGC (Reg M-C)');
    expect(database.formatLadderFullName({slot: 'rby', name: 'RBY'})).toBe('RBY');
  });

  test('syncs archived seasons alongside active slot replacements', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC 2026 Reg M-C
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: archived
  teams: 20
- name: VGC
  format: gen9championsvgc2026regmd
  version: '0.11.0'
  id: gen9championsvgc2026regmd
  team: pools
  status: active
  teams: 20
`, 1_765_000_000);

      const currentVgc = db.getActiveLadderBySlot('vgc')!;
      expect(currentVgc.id).toBe('gen9championsvgc2026regmd');
      expect(currentVgc.teams).toBe(20);
      const old = db.getLadder('gen9championsvgc2026regmc')!;
      expect(old.slot).toBe('vgc');
      expect(old.status).toBe('archived');
      expect(old.name).toBe('VGC 2026 Reg M-C');
      expect(old.archivedAt).toBe(1_765_000_000);
    } finally {
      db.close();
    }
  });

  test('preserves rotated archived ladder titles across subsequent YAML syncs', () => {
    const db = new database.Database(':memory:');
    try {
      const laddersYaml = `
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  teams: 20
  status: active
  min: 4
`;
      db.syncLaddersFromYaml(laddersYaml, 1_760_000_000);
      db.rotateLadder({
        oldLadderId: 'gen9championsvgc2026regmc',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_765_000_000,
      });
      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_765_000_000);
      db.syncLaddersFromYaml(laddersYaml, 1_766_000_000);
      const oldVgc = db.getLadder('gen9championsvgc2026regmc')!;
      expect(oldVgc.name).toBe('VGC 2026 Reg M-C');
      expect(oldVgc.status).toBe('archived');
      expect(oldVgc.archivedAt).toBe(1_765_000_000);
    } finally {
      db.close();
    }
  });

  test('derives min agents automatically from team mode when rotating ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  teams: 20
  status: active
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')!.version).toBe(database.SIM_VERSION);
      expect(db.getLadder('gen9championsvgc2026regmc')!.min).toBe(4);
      const rotated = db.rotateLadder({
        oldLadderId: 'gen9championsvgc2026regmc',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_765_000_000,
      });
      expect(rotated.newLadder!.min).toBe(4);
    } finally {
      db.close();
    }
  });

  function seedTwoProjectsWithFourActiveVersions(db: database.Database) {
    db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  min: 4
  teams: 20
`, 1_760_000_000);
    db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.100001
`, undefined, 1_760_000_000);
    db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
    db.setAgentLadders('foul-play', database.ALL_SLOTS, 1_760_000_000);

    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const ladderId = 'gen9championsvgc2026regmc';
    const dummyTeams = Array.from({length: 20}, (_, i) => `Pikachu|||static|||||||]${i}`);

    let seq = 1;
    for (const agent of [zero, fp]) {
      const sub1 = db.createSubmission({
        agentId: agent.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${agent.slug}-1.0.0.tar.zst`,
        sha256: String(seq++).padStart(64, '0'),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: dummyTeams},
        now: 1_760_000_000 + seq * 1000,
      });
      db.applySubmissionStatus({
        versionId: sub1.id,
        smokeStatus: 'passed',
        now: 1_760_000_010 + seq * 1000,
      });
      db.quarantineVersion(
        agent.slug,
        '1.0.0',
        'Transient infra glitch',
        1_760_000_020 + seq * 1000
      );
      db.refundCooldown(agent.slug, 1_760_000_025 + seq * 1000);
      const sub2 = db.createSubmission({
        agentId: agent.id,
        version: '1.1.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${agent.slug}-1.1.0.tar.zst`,
        sha256: String(seq++).padStart(64, '0'),
        ladderIds: [ladderId],
        now: 1_760_000_030 + seq * 1000,
      });
      db.applySubmissionStatus({
        versionId: sub2.id,
        smokeStatus: 'passed',
        now: 1_760_000_040 + seq * 1000,
      });
      db.unquarantineVersion(agent.slug, '1.0.0', 1_760_000_050 + seq * 1000);
    }
    return ladderId;
  }

  test('counts distinct active projects rather than version rows for min gating', () => {
    const db = new database.Database(':memory:');
    try {
      const ladderId = seedTwoProjectsWithFourActiveVersions(db);
      const entries = db.getLeaderboardEntries(ladderId);
      expect(entries.filter(e => e.role !== 'retired')).toHaveLength(4);
      expect(
        arena.buildLadderMatchState({
          ladder: db.getLadder(ladderId)!,
          entries,
          pairs: db.getPairAggregatesForLadder(ladderId),
        })
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('retains 14-day cooldown after self-quarantine until refunded', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
      const zero = db.getAgentBySlug('0-error')!;
      const sub = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: '1'.repeat(64),
        ladderIds: ['gen9randombattle'],
        now: 1_760_001_000,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_001_010});
      db.quarantineVersion('0-error', '1.0.0', 'Self quarantine', 1_760_001_020);
      expect(db.computeAgentSubmissionStatus(zero.id, 1_760_001_025).reason).toContain(
        '14-day cooldown active'
      );
      db.refundCooldown('0-error', 1_760_001_030);
      expect(db.computeAgentSubmissionStatus(zero.id, 1_760_001_035).canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('keeps outgoing ladder in settling on rotation until manually archived', () => {
    const db = new database.Database(':memory:');
    try {
      const ladderId = seedTwoProjectsWithFourActiveVersions(db);
      const rotated = db.rotateLadder({
        oldLadderId: ladderId,
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_766_000_000,
      });
      expect(rotated.oldLadder.status).toBe('settling');
      expect(db.getLeaderboardEntries(ladderId).some(e => e.role !== 'retired')).toBe(true);
      db.setLadderStatus(ladderId, 'archived', 1_766_000_100);
      expect(db.getLadder(ladderId)!.status).toBe('archived');
      expect(db.getLeaderboardEntries(ladderId).every(e => e.role === 'retired')).toBe(true);
    } finally {
      db.close();
    }
  });

  test('setLadderWeights rejects non-live ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: upcoming
`, 1_760_000_000);
      expect(() => db.setLadderWeights({gen3ou20261109: 50})).toThrow(/Only active or settling/);
    } finally {
      db.close();
    }
  });

  test('setLadderWeights rejects total shares exceeding 100%', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      expect(() => db.setLadderWeights({gen1ou20261109: 70, gen3ou20261109: 40}, 1_760_000_010))
        .toThrow(/110%/);
      expect(db.getLadderWeights()).toEqual({});
    } finally {
      db.close();
    }
  });

  test('setLadderWeights persists through settling until archive clears it', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      expect(db.setLadderWeights({gen1ou20261109: 100}, 1_760_000_010))
        .toEqual({gen1ou20261109: 100});
      expect(db.getLadderWeights()).toEqual({gen1ou20261109: 100});
      db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_020);
      expect(db.getLadderWeights()).toEqual({gen1ou20261109: 100});
      db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_030);
      expect(db.getLadderWeights()).toEqual({});
    } finally {
      db.close();
    }
  });

  function withTwoActiveRbyEntrants(
    fn: (ctx: {db: database.Database; vaId: number; vbId: number}) => void
  ): void {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alpha-dev: alpha.1001
- name: Beta
  active: 2026
  arena:
    owners:
      beta-dev: beta.1002
`, undefined, 1_760_000_000);
      const a = db.getAgentBySlug('alpha')!;
      const b = db.getAgentBySlug('beta')!;
      db.setAgentLadders(a.id, ['rby'], 1_760_000_000);
      db.setAgentLadders(b.id, ['rby'], 1_760_000_000);
      const va = db.createSubmission({
        agentId: a.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/a.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'], now: 1_760_000_010,
      });
      const vb = db.createSubmission({
        agentId: b.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/b.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'], now: 1_760_000_011,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_760_000_020});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_760_000_021});
      fn({db, vaId: va.id, vbId: vb.id});
    } finally {
      db.close();
    }
  }

  test('setLadderAgentWeights rejects out-of-range weights', () => {
    withTwoActiveRbyEntrants(({db, vaId}) => {
      expect(() => db.setLadderAgentWeights('gen1ou20261109', {[vaId]: -1}))
        .toThrow(/between 0 and 100/);
    });
  });

  test('setLadderAgentWeights rejects total shares exceeding 100%', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      expect(() => db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 70, [vbId]: 40}))
        .toThrow(/110%/);
    });
  });

  test('setLadderAgentWeights allows 0% entrant pause', () => {
    withTwoActiveRbyEntrants(({db, vaId}) => {
      expect(db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 0})).toEqual({[vaId]: 0});
    });
  });

  test('setLadderAgentWeights persists valid entrant share split', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      expect(db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 70, [vbId]: 30}))
        .toEqual({[vaId]: 70, [vbId]: 30});
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vaId]: 70, [vbId]: 30});
    });
  });

  test('retireLadderEntry clears entrant matchmaking weight', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 60, [vbId]: 40});
      db.retireLadderEntry('gen1ou20261109', 'alpha', '1.0.0', 1_760_000_030);
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vbId]: 40});
    });
  });

  test('retireActiveLadderEntry ignores already-retired entries without duplicate events', () => {
    withTwoActiveRbyEntrants(({db, vaId}) => {
      expect(database.retireActiveLadderEntry(db.db, 'gen1ou20261109', vaId, 1_760_000_030))
        .toBe(true);
      expect(database.retireActiveLadderEntry(db.db, 'gen1ou20261109', vaId, 1_760_000_099))
        .toBe(false);

      const entry = db.db.prepare(
        'SELECT retired_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
      ).get('gen1ou20261109', vaId) as {retired_at: number | null};
      expect(entry.retired_at).toBe(1_760_000_030);
      const events = db.db.prepare(
        'SELECT COUNT(*) AS n FROM ladder_entry_events ' +
        "WHERE ladder_id = ? AND version_id = ? AND event = 'retired'"
      ).get('gen1ou20261109', vaId) as {n: number};
      expect(events.n).toBe(1);
    });
  });

  test('quarantineVersion clears entrant matchmaking weight', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 60, [vbId]: 40});
      db.quarantineVersion('beta', '1.0.0', 'crash', 1_760_000_040);
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vaId]: 60});
    });
  });

  test('getRecentMatchesForAgentOnLadders returns newest matches across multiple ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Alpha
  arena:
    owners:
      alice: alice.1
- name: Beta
  arena:
    owners:
      bob: bob.2
`, undefined, 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby', 'adv'], 1_760_000_000);
      db.setAgentLadders(beta.id, ['rby', 'adv'], 1_760_000_000);
      const vA = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: 1_760_000_001,
      });
      const vB = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: 1_760_000_002,
      });
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: 1_760_000_003});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: 1_760_000_004});
      const rec = (id: string, ladderId: string, completedAt: number) =>
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: vA.id,
            p2VersionId: vB.id,
            seed: '1,2,3,4',
            category: 'WW',
            games: [
              {
                outcome: 'W',
                turns: 10,
                endReason: 'win',
                p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'W',
                turns: 10,
                endReason: 'win',
                p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt,
          },
        });
      rec('m-rby-1', 'gen1ou20261109', 1_760_000_100);
      rec('m-adv-1', 'gen3ou20261109', 1_760_000_200);
      rec('m-rby-2', 'gen1ou20261109', 1_760_000_300);

      const top2 = db.getRecentMatchesForAgentOnLadders(
        alpha.id,
        ['gen1ou20261109', 'gen3ou20261109'],
        2
      );
      expect(top2.map(m => m.id)).toEqual(['m-rby-2', 'm-adv-1']);
      expect(db.getRecentMatchesForAgentOnLadders(alpha.id, [])).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('keeps settling pools ladder active when one of four projects is quarantined', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  min: 4
  teams: 20
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.100001
- name: PokeChamp
  active: 2026
  arena:
    owners:
      seth: seth.100002
- name: Metamon
  active: 2026
  arena:
    owners:
      jake: jake.100003
`, undefined, 1_760_000_000);
      for (const s of ['0-error', 'foul-play', 'pokechamp', 'metamon']) {
        db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
      }

      const ladderId = 'gen9championsvgc2026regmc';
      const dummyTeams = Array.from({length: 20}, (_, i) => `Pikachu|||static|||||||]${i}`);
      let seq = 1;
      for (const slug of ['0-error', 'foul-play', 'pokechamp', 'metamon']) {
        const agent = db.getAgentBySlug(slug)!;
        const sub = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: `https://github.com/pkmn/${slug}-1.0.0.tar.zst`,
          sha256: String(seq++).padStart(64, '0'),
          ladderIds: [ladderId],
          teamsByLadder: {[ladderId]: dummyTeams},
          now: 1_760_000_000 + seq * 1000,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: 1_760_000_010 + seq * 1000,
        });
      }

      const rotated = db.rotateLadder({
        oldLadderId: ladderId,
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_766_000_000,
      });
      expect(rotated.oldLadder.status).toBe('settling');

      db.quarantineVersion('0-error', '1.0.0', 'Strategic crash', 1_766_000_100);
      const ladderAfter = db.getLadder(ladderId)!;
      expect(ladderAfter.status).toBe('settling');

      const rosterIds = new Set(db.getActiveRosterForLadder(ladderId).map(r => r.agentId));
      expect(rosterIds.size).toBe(4);
      expect(arena.buildLadderMatchState({
        ladder: ladderAfter,
        entries: db.getLeaderboardEntries(ladderId),
        pairs: db.getPairAggregatesForLadder(ladderId),
        rosterAgentIds: rosterIds,
      })).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('populates full-graph covariance while excluding unavailable versions', () => {
    const entries = [
      {versionId: 10, agentId: 1, role: 'champion', elo: 1500, se: 80, matches: 4},
      {versionId: 20, agentId: 2, role: 'champion', elo: 1550, se: 80, matches: 4},
      {versionId: 30, agentId: 3, role: 'champion', elo: 1600, se: 80, matches: 4},
    ];
    const pairs = [
      {lowVersionId: 10, highVersionId: 30, ww: 1, wt: 0, split: 2, tl: 0, ll: 1},
      {lowVersionId: 20, highVersionId: 30, ww: 1, wt: 0, split: 2, tl: 0, ll: 1},
    ];
    const state = arena.buildLadderMatchState({
      ladder: {id: 'gen1ou20261109', status: 'active', min: 2},
      entries,
      pairs,
      unavailableVersionIds: new Set([30]),
    });
    expect(state).toBeDefined();
    expect(state!.activeAgentIndices).toEqual([0, 1]);
    expect(state!.covariance).toHaveLength(9);
    expect(state!.sigmaTau).toBeGreaterThanOrEqual(0);
    expect(state!.tieKappa).toBe(0);
    // Version 10 and 20 have 0 direct games, so covariance[0, 1] is strictly tighter via bridge 30
    // than their independent prior variance.
    const varDiff = state!.covariance![0] + state!.covariance![4] - 2 * state!.covariance![1];
    const priorVar = 2 * Math.pow(350 / ratings.ELO_SCALE, 2);
    expect(varDiff).toBeLessThan(priorVar * 0.5);
  });
});

describe('Smogon lookup', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubSmogonTooltipFetch() {
    globalThis.fetch = ((input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      expect(url).toContain('__scraper-token=test-token');
      if (url.includes('members/?username=pre')) {
        return Promise.resolve(new Response(null, {
          status: 303,
          headers: {location: 'https://www.smogon.com/forums/members/pre.10544/'},
        }));
      }
      if (url.includes('?tooltip=1')) {
        const hdrs = new Headers(init?.headers);
        expect(hdrs.get('accept')).toBe('application/json');
        expect(hdrs.get('x-requested-with')).toBe('XMLHttpRequest');
      }
      if (url.includes('members/10544/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <span class="memberTooltip-nameWrapper">
                  <a href="/forums/members/pre.10544/" class="username "
                     data-user-id="10544">pre</a>
                </span>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      if (url.includes('members/1/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <a href="/forums/members/chaos.1/" class="username ">
                  <span class="username--staff username--admin">chaos &amp; co&#039;s</span>
                </a>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      if (url.includes('members/666/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <a href="/forums/members/cheater.666/" class="username ">
                  <span class="username--banned">cheater</span>
                </a>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      return Promise.resolve(new Response(null, {status: 404}));
    });
  }

  test('parseIdentifier extracts IDs or usernames across formats', () => {
    expect(smogon.parseIdentifier(10544)).toEqual({id: 10544});
    expect(smogon.parseIdentifier('10544')).toEqual({id: 10544});
    expect(smogon.parseIdentifier('pre.10544')).toEqual({id: 10544, username: 'pre'});
    expect(smogon.parseIdentifier('https://www.smogon.com/forums/members/pre.10544/'))
      .toEqual({id: 10544, username: 'pre'});
    expect(smogon.parseIdentifier('/forums/members/10544/'))
      .toEqual({id: 10544, username: undefined});
    expect(smogon.parseIdentifier('Dr. Perfidious')).toEqual({username: 'Dr. Perfidious'});
  });

  test('parseIdentifier rejects out-of-range numeric Smogon IDs', () => {
    expect(() => smogon.parseIdentifier('bad.99999999999999999')).toThrow(/Invalid Smogon/);
  });

  test('lookupUser resolves usernames via 303 redirect to tooltip JSON', async () => {
    stubSmogonTooltipFetch();
    expect(await smogon.lookupUser('pre', 'test-token')).toEqual({
      id: 10544,
      username: 'pre',
      slug: 'pre',
      url: 'https://www.smogon.com/forums/members/pre.10544/',
      banned: false,
    });
  });

  test('lookupUser decodes HTML entities in staff tooltip usernames', async () => {
    stubSmogonTooltipFetch();
    expect(await smogon.lookupUser(1, 'test-token')).toEqual({
      id: 1,
      username: "chaos & co's",
      slug: 'chaos',
      url: 'https://www.smogon.com/forums/members/chaos.1/',
      banned: false,
    });
  });

  test('lookupUser flags banned Smogon accounts', async () => {
    stubSmogonTooltipFetch();
    const banned = await smogon.lookupUser('cheater.666', 'test-token');
    expect(banned.banned).toBe(true);
  });

  test('lookupUser refuses off-domain redirects before leaking scraper token', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (input: string | URL | Request) => {
      const u = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(u);
      return Promise.resolve(
        new Response('', {status: 302, headers: {location: 'https://evilsmogon.com/steal'}})
      );
    };
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
    expect(requestedUrls.some(u => u.includes('evilsmogon.com'))).toBe(false);
  });

  test('lookupUser rejects Smogon redirects specifying a non-default port', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (input: string | URL | Request) => {
      const u = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(u);
      return Promise.resolve(
        new Response('', {
          status: 302,
          headers: {location: 'https://www.smogon.com:8443/forums/members/pre.10544/'},
        })
      );
    };
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
    expect(requestedUrls.some(u => u.includes(':8443'))).toBe(false);
  });

  test('lookupUser rejects Smogon redirects containing userinfo credentials', async () => {
    globalThis.fetch = () => Promise.resolve(
      new Response('', {
        status: 302,
        headers: {location: 'https://user:pass@www.smogon.com/forums/members/pre.10544/'},
      })
    );
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
  });

  test('lookupUser flags captive-portal HTML responses as connectivity errors', async () => {
    globalThis.fetch = () => Promise.resolve(
      new Response('<!doctype html><html><body>Airplane Wi-Fi</body></html>', {
        status: 200,
        headers: {'content-type': 'text/html; charset=utf-8'},
      })
    );
    await expect(smogon.lookupUser(10544, 'test-token'))
      .rejects.toMatchObject({connectivity: true});
  });
});

describe('project ownership sync', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-db-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('rejects duplicate GitHub owner logins across projects', () => {
    expect(() => database.parseArenaProjects(`
- name: Alpha
  active: 2026
  arena:
    owners:
      SharedDev: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      shareddev: other.99999
`, tmpDir)).toThrow(/GitHub owner "shareddev" is assigned to both "Alpha" and "Beta"/);
  });

  test('rejects duplicate numeric Smogon IDs across projects offline', () => {
    expect(() => database.parseArenaProjects(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: old_handle.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: https://www.smogon.com/forums/members/renamed_handle.10544/
`, tmpDir)).toThrow(/Smogon ID 10544 is assigned to both "Alpha" and "Beta"/);
  });

  test('rejects duplicate resolved Smogon IDs across projects during live lookup', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: renamed_pre
`, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.resolve({
          id: 10544,
          username: 'renamed_pre',
          slug: 'renamed-pre',
          url: 'https://www.smogon.com/forums/members/renamed-pre.10544/',
          banned: false,
        }),
      })).rejects.toThrow(/Smogon ID 10544 \("renamed_pre"\) is assigned to both/);
    } finally {
      db.close();
    }
  });

  test('resolves initial Smogon usernames during live sync', async () => {
    const db = new database.Database(':memory:');
    try {
      const lookupCalls: Array<string | number> = [];
      await db.syncProjectsFromYamlWithSmogon(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      scheibo: pre
`, {
        avatarsDir: tmpDir,
        lookupSmogon: raw => {
          lookupCalls.push(raw);
          return Promise.resolve({
            id: 10544,
            username: 'pre',
            slug: 'pre',
            url: 'https://www.smogon.com/forums/members/pre.10544/',
            banned: false,
          });
        },
        now: 1000,
      });
      expect(lookupCalls).toEqual(['pre']);
      expect(db.getDeveloperByGitHub('scheibo')).toMatchObject({
        smogonId: 10544,
        smogonUsername: 'pre',
      });
    } finally {
      db.close();
    }
  });

  test('refreshes renamed Smogon usernames by immutable numeric ID', async () => {
    const db = new database.Database(':memory:');
    try {
      let currentName = 'pre';
      const lookupCalls: Array<string | number> = [];
      const mockLookup = (raw: string | number) => {
        lookupCalls.push(raw);
        return Promise.resolve({
          id: 10544,
          username: currentName,
          slug: currentName,
          url: `https://www.smogon.com/forums/members/${currentName}.10544/`,
          banned: false,
        });
      };
      const yamlText = `
- name: Foul Play
  active: 2021
  arena:
    owners:
      scheibo: pre
`;
      await db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: mockLookup,
        now: 1000,
      });
      currentName = 'pre_new';
      lookupCalls.length = 0;
      await db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: mockLookup,
        now: 2000,
      });
      expect(lookupCalls).toEqual([10544]);
      expect(db.getDeveloperByGitHub('scheibo')).toMatchObject({
        smogonId: 10544,
        smogonUsername: 'pre_new',
      });
    } finally {
      db.close();
    }
  });

  test('marks banned Smogon owners with bad standing to block submissions', async () => {
    const db = new database.Database(':memory:');
    try {
      const yamlText = `
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
`;
      db.syncProjectsFromYaml(yamlText, tmpDir, 1000);
      db.setAgentLadders('foul-play', database.ALL_SLOTS, 1000);
      await expect(db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.resolve({
          id: 535629,
          username: 'pmariglia',
          slug: 'pmariglia',
          url: 'https://www.smogon.com/forums/members/pmariglia.535629/',
          banned: true,
        }),
        now: 2000,
      })).rejects.toThrow(/is banned/);
      expect(db.getDeveloperByGitHub('pmariglia')?.smogonStanding).toBe('bad');
      const fp = db.getAgentBySlug('foul-play')!;
      expect(db.computeAgentSubmissionStatus(fp.id).canSubmit).toBe(false);
      expect(db.computeAgentSubmissionStatus(fp.id).reason).toMatch(/not in good standing/);
    } finally {
      db.close();
    }
  });

  test('persists newly discovered banned owners while syncing remaining projects', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Bad Proj
  active: 2026
  arena:
    owners:
      badgh: 666
- name: Good Proj
  active: 2026
  arena:
    owners:
      goodgh: 777
`, {
        avatarsDir: tmpDir,
        lookupSmogon: id => Promise.resolve({
          id: Number(id),
          username: `u${String(id)}`,
          slug: `u${String(id)}`,
          url: `https://www.smogon.com/forums/members/${String(id)}/`,
          banned: Number(id) === 666,
        }),
        now: 1_760_000_100,
      })).rejects.toThrow(/is banned/);
      expect(db.getDeveloperByGitHub('badgh')?.smogonStanding).toBe('bad');
      expect(db.getAgentBySlug('good-proj')).toBeDefined();
      db.setAgentLadders('bad-proj', ['rby'], 1_760_000_105);
      db.setAgentLadders('good-proj', ['rby'], 1_760_000_105);
      db.linkDeveloperDiscord('badgh', '111111', 'baduser');
      db.linkDeveloperDiscord('goodgh', '222222', 'gooduser');
      expect(db.getCompetitorDiscordIds()).toEqual(['222222']);
    } finally {
      db.close();
    }
  });

  test('short-circuits remaining Smogon lookups after a connectivity failure', async () => {
    const db = new database.Database(':memory:');
    try {
      const attempted: Array<string | number> = [];
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: pmariglia.535629
`, {
        avatarsDir: tmpDir,
        lookupSmogon: raw => {
          attempted.push(raw);
          const err = new TypeError('fetch failed');
          return Promise.reject(err);
        },
        now: 1000,
      })).rejects.toMatchObject({connectivity: true});
      expect(attempted).toEqual([10544]);
      expect(db.getAgentBySlug('alpha')).toBeDefined();
      expect(db.getAgentBySlug('beta')).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('syncs valid projects when an initial username lookup fails offline', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Unresolved
  active: 2026
  arena:
    owners:
      offline_dev: some_username
- name: Resolved
  active: 2026
  arena:
    owners:
      pre_gh: pre.10544
`, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.reject(new TypeError('fetch failed')),
        now: 1000,
      })).rejects.toMatchObject({connectivity: true});
      expect(db.getAgentBySlug('resolved')).toBeDefined();
      expect(db.getDeveloperByGitHub('pre_gh')?.smogonId).toBe(10544);
    } finally {
      db.close();
    }
  });

  test('syncs active projects offline while ignoring historical-only projects', () => {
    const avatarsDir = path.join(tmpDir, 'avatars');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(path.join(avatarsDir, 'foul-play.png'), 'PNG');

    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      PMariglia: pmariglia.535629
- name: Metamon
  active: 2025
  arena:
    owners:
      jakegrigsby: 2001
- name: Historical Only
  active: [2019, 2020]
`, avatarsDir, 1_760_000_000);

      expect(db.getAgentBySlug('foul-play')?.status).toBe('pending');
      db.setAgentLadders('foul-play', ['rby', 'adv'], 1_760_000_000);
      const fp = db.getAgentBySlug('foul-play')!;
      expect(fp.logo).toBe('foul-play.png');
      expect(fp.status).toBe('qualified');
      expect(db.getAgentLadders(fp.id)).toEqual(['rby', 'adv']);
      expect(db.getAgentBySlug('metamon')?.status).toBe('pending');
      expect(db.getAgentBySlug('historical-only')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('auto-detects .webp project logos before .png fallback', () => {
    const avatarsDir = path.join(tmpDir, 'avatars-webp');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(path.join(avatarsDir, 'mewstruck.webp'), 'WEBP');
    fs.writeFileSync(path.join(avatarsDir, 'mewstruck.png'), 'PNG');
    fs.writeFileSync(path.join(avatarsDir, 'mikumiku.png'), 'PNG');
    fs.writeFileSync(path.join(avatarsDir, 'foul-play.gif'), 'GIF');

    const parsed = database.parseArenaProjects(`
- name: mewstruck
  active: 2025
  arena:
    logo: {width: 336, height: 336}
    owners:
      dev1: dev1.1001
- name: mikumiku
  active: 2025
  arena:
    owners:
      dev2: dev2.1002
- name: Foul Play
  active: 2019
  arena:
    logo: {file: foul-play.gif, width: 46, height: 70}
    owners:
      dev3: dev3.1003
`, avatarsDir);

    expect(parsed.find(p => p.slug === 'mewstruck')?.logo).toBe('mewstruck.webp');
    expect(parsed.find(p => p.slug === 'mikumiku')?.logo).toBe('mikumiku.png');
    expect(parsed.find(p => p.slug === 'foul-play')?.logo).toBe('foul-play.gif');
  });

  test('preserves linked GitHub or Discord OAuth IDs across YAML re-syncs', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      PMariglia: pmariglia.535629
`, tmpDir, 1_760_000_000);
      db.linkDeveloperGitHubId('PMariglia', 4242);
      db.linkDeveloperDiscord('PMariglia', '283674461268344832', 'pmariglia');

      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia_renamed.535629
`, tmpDir, 1_760_000_200);

      const dev = db.getDeveloperByGitHub('pmariglia')!;
      expect(dev.smogonUsername).toBe('pmariglia_renamed');
      expect(dev.githubId).toBe(4242);
      expect(dev.discordId).toBe('283674461268344832');

      db.unlinkDeveloperDiscord('pmariglia');
      expect(db.getDeveloperByGitHub('pmariglia')!.discordId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('disables removed projects while deleting dropped owner rows', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
      coauthor: coauthor.1002
- name: Metamon
  active: 2025
  arena:
    owners:
      jakegrigsby: 2001
`, tmpDir, 1_760_000_000);
      const mmId = db.getAgentBySlug('metamon')!.id;

      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
`, tmpDir, 1_760_000_200);

      expect(db.getDeveloperByGitHub('coauthor')).toBeUndefined();
      expect(db.getAgentById(mmId)!.status).toBe('disabled');
      expect(db.getDeveloperByGitHub('jakegrigsby')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('retains qualified unowned projects with empty owners map', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
`, undefined, 1_760_000_100);
      db.setAgentLadders('0-error', ['rby'], 1_760_000_100);
      const zeroAgent = db.getAgentBySlug('0-error')!;
      const vZero = db.createSubmission({
        agentId: zeroAgent.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_200,
      });
      db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_760_000_210});

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners: {}
`, undefined, 1_760_000_300);

      expect(db.getAgentBySlug('0-error')!.status).toBe('qualified');
      expect(db.getDevelopersForAgent(zeroAgent.id)).toEqual([]);
      expect(db.getActiveEntriesForAgent(zeroAgent.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('preserves developer primary key across project reassignments', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
`, undefined, 1_760_000_100);
      db.setAgentLadders('0-error', ['rby'], 1_760_000_100);
      db.setAgentLadders('foul-play', ['rby'], 1_760_000_100);

      db.linkDeveloperGitHubId('scheibo', 1001);
      db.linkDeveloperDiscord('scheibo', '513513270670262284', 'scheibo');

      const zeroAgent = db.getAgentBySlug('0-error')!;
      const fpAgent = db.getAgentBySlug('foul-play')!;
      const initialDev = db.getDeveloperByGitHub('scheibo')!;

      const vZero = db.createSubmission({
        agentId: zeroAgent.id,
        developerId: initialDev.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_200,
      });

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners: {}
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
      scheibo: pre.10544
`, undefined, 1_760_000_300);

      const movedDev = db.getDeveloperByGitHub('scheibo')!;
      expect(movedDev.id).toBe(initialDev.id);
      expect(movedDev.agentId).toBe(fpAgent.id);
      expect(movedDev.githubId).toBe(1001);
      expect(movedDev.discordId).toBe('513513270670262284');
      expect(db.getVersionById(vZero.id)!.developerId).toBe(initialDev.id);

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
`, undefined, 1_760_000_400);

      const returnedDev = db.getDeveloperByGitHub('scheibo')!;
      expect(returnedDev.id).toBe(initialDev.id);
      expect(returnedDev.agentId).toBe(zeroAgent.id);
    } finally {
      db.close();
    }
  });

  test('syncs Discord guild membership snapshots', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncDiscordMembers([
        {id: '513513270670262284', username: 'scheibo'},
        {id: '283674461268344832', username: 'pmariglia'},
      ]);
      expect(db.isDiscordMember('513513270670262284')).toBe(true);
      expect(db.isDiscordMember('999999999999999999')).toBe(false);
      expect(db.isDiscordMember(undefined)).toBe(false);

      db.syncDiscordMembers([{id: '283674461268344832', username: 'pmariglia'}]);
      expect(db.isDiscordMember('513513270670262284')).toBe(false);
      expect(db.isDiscordMember('283674461268344832')).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('identifier validation', () => {
  test('validateAgentName accepts 1–18 character Showdown-safe names', () => {
    expect(validateAgentName('0 ERROR')).toBe('0 ERROR');
    expect(validateAgentName("Mew's Truck")).toBe("Mew's Truck");
    expect(validateAgentName('PokéChamp 18Chars!')).toBe('PokéChamp 18Chars!');
  });

  test('validateAgentName rejects reserved prefixes, pipes, or >18-char names', () => {
    expect(() => validateAgentName('Name With Nineteen!')).toThrow(/1–18 characters/);
    expect(() => validateAgentName('Guest 1234')).toThrow(/guest/i);
    expect(() => validateAgentName('@RankPrefix')).toThrow(/rank or command/);
    expect(() => validateAgentName('~AdminBot')).toThrow(/rank or command/);
    expect(() => validateAgentName('/slashcmd')).toThrow(/rank or command/);
    expect(() => validateAgentName('Pipe|Name')).toThrow(/Showdown|reserved/i);
    expect(() => validateAgentName('Double  Space')).toThrow(/Showdown/);
    expect(() => validateAgentName('12345')).toThrow(/at least one ASCII letter/);
  });

  test('validateVersion accepts 1–12 character safe version tags', () => {
    expect(validateVersion('1.0.0')).toBe('1.0.0');
    expect(validateVersion('1.4.1-t3')).toBe('1.4.1-t3');
    expect(validateVersion('v2026.11.11a')).toBe('v2026.11.11a');
  });

  test('validateVersion rejects path characters or >12-char tags', () => {
    expect(() => validateVersion('v2026.11.11ab')).toThrow(/1–12 characters/);
    expect(() => validateVersion('-bad')).toThrow(/1–12 characters/);
    expect(() => validateVersion('..')).toThrow(/1–12 characters/);
    expect(() => validateVersion('1.0/bad')).toThrow(/1–12 characters/);
  });

  test('rejects distinct project names that collide under Showdown toID', () => {
    expect(() => database.parseArenaProjects(`
- name: Foo Bar
  active: 2026
  arena:
    owners:
      alice: alice.1
- name: FooBar
  active: 2026
  arena:
    owners:
      bob: bob.2
`)).toThrow(/Duplicate Pokémon Showdown ID "foobar"/);
  });

  test('createSubmission enforces the 12-character version limit', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
      const agent = db.getAgentBySlug('0-error')!;
      expect(() => db.createSubmission({
        agentId: agent.id,
        version: '1.2.3-rc45678',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
      })).toThrow(/1–12 characters/);
    } finally {
      db.close();
    }
  });

  test('getTournamentClosesAt computes 00:00 UTC strictly before startsAt', () => {
    const midDayStart = Math.floor(Date.parse('2026-11-15T18:00:00Z') / 1000);
    const sameDayMidnight = Math.floor(Date.parse('2026-11-15T00:00:00Z') / 1000);
    const prevDayMidnight = Math.floor(Date.parse('2026-11-14T00:00:00Z') / 1000);
    expect(database.getTournamentClosesAt(midDayStart)).toBe(sameDayMidnight);
    expect(database.getTournamentClosesAt(sameDayMidnight)).toBe(prevDayMidnight);
  });
});

describe('discord watches', () => {
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
- name: Beta
  arena:
    owners:
      dev2: '1002'
- name: Gamma
  arena:
    owners:
      dev3: '1003'
- name: Delta
  arena:
    owners:
      dev4: '1004'
- name: Epsilon
  arena:
    owners:
      dev5: '1005'
- name: Zeta
  arena:
    owners:
      dev6: '1006'
`;

  const sampleLadders = `
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
- name: RAND
  format: gen9randombattle
  id: gen9randombattle20261109
  team: random
  status: active
`;

  test('migration 0008-discord-watches.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0008-discord-watches.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-watch-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (file === 'discord-watches.sql') continue;
        fs.copyFileSync(path.join(database.SCHEMA_DIR, file), path.join(preSchemaDir, file));
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0008-discord-watches.sql') continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0009-info-status.sql maps legacy supports_info to partial/none', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-info-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (file === 'smoke-diagnostics.sql' || file === 'match-games.sql') continue;
        let schemaSql = file === 'matches.sql'
          ? PRE_0041_MATCHES_SQL
          : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'ladders.sql') schemaSql = restorePre0041LaddersSchema(schemaSql);
        if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(
              'se REAL NOT NULL DEFAULT 350.0,',
              'se REAL NOT NULL DEFAULT 350.0,\n  lcb REAL NOT NULL DEFAULT 814.0,'
            )
            .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,')
            .replace('ranked_at INTEGER,', 'settled_at INTEGER,');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql)
            .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql.split('\n').filter(line => !addedCols.test(line)).join('\n');
        } else if (file === 'rating-snapshots.sql') {
          schemaSql = schemaSql.replace(
            'se REAL NOT NULL,',
            'se REAL NOT NULL,\n  lcb REAL NOT NULL,'
          );
        } else if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_(?:game[12]_gpu_percent|elo_(?:before|after))|' +
            'started_at|game[12]_duration_millis)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/game2_win_history TEXT,/, 'game2_win_history TEXT');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, '0006-smoke-diagnostics.sql'),
        path.join(preSchemaDir, 'smoke-diagnostics.sql')
      );
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0009-info-status.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0022-smoke-diagnostics-created-index.sql' ||
          file === '0023-drop-lcb.sql' ||
          file === '0024-rename-settled-at.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql' ||
          file === '0041-match-games.sql' ||
          file === '0042-byot-ladders-and-normalized-matches.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.syncLadders(undefined, 1000);
      preDb.db.prepare("UPDATE ladders SET status = 'active'").run();
      preDb.syncProjectsFromYaml(
        '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n',
        undefined,
        1000
      );
      const alpha = preDb.getAgentBySlug('alpha')!;
      const v1Id = Number(
        preDb.db.prepare(
          `INSERT INTO agent_versions (
            agent_id, version, package, url, sha256, ladders_json, tournaments_json,
            smoke_status, submitted_at, notified
          ) VALUES (?, '1.0.0', 'bundle', 'https://example.com/a.tar.zst', ?, '["gen1ou20261109"]',
            '[]', 'passed', 1000, 1)`
        ).run(alpha.id, 'a'.repeat(64)).lastInsertRowid
      );
      preDb.db.prepare(
        `INSERT INTO smoke_diagnostics (
          version_id, ladder_id, format, turns, end_reason, duration_millis,
          battle_log, supports_info, created_at
        ) VALUES
          (?, 'gen1ou20261109', 'gen1ou', 5, 'win', 1000, '|turn|1', 1, 1001),
          (?, 'gen9ou20261109', 'gen9ou', 5, 'win', 1000, '|turn|1', 0, 1002)`
      ).run(v1Id, v1Id);
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const diags = migrated.getSmokeDiagnosticsForVersion(v1Id);
        expect(diags.map(d => d.infoStatus)).toEqual(['partial', 'none']);
        expect(database.combineInfoStatus(['full', 'full'])).toBe('full');
        expect(database.combineInfoStatus(['full', 'partial'])).toBe('partial');
        expect(database.combineInfoStatus(['full', 'none'])).toBe('none');
        expect(database.combineInfoStatus([])).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0010-unlimited-smoke-tests.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0010-unlimited-smoke-tests.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-smoke-limit-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'agents.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*(unlimited_smoke_tests|versioning)\b/.test(line))
            .join('\n')
            .replace(/updated_at INTEGER NOT NULL,/, 'updated_at INTEGER NOT NULL');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0010-unlimited-smoke-tests.sql' || file === '0040-agents-versioning.sql') {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.db.exec(
        'INSERT INTO agents (slug, name, status, updated_at) ' +
        "VALUES ('alpha', 'Alpha', 'pending', 1000)"
      );
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        expect(migrated.getAgentBySlug('alpha')?.unlimitedSmokeTests).toBe(false);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0011-developer-api-tokens.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0011-developer-api-tokens.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-api-token-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'developers.sql') {
          const tokenColRe =
            /^\s*(api_token_hash|api_token_prefix|api_token_created_at|api_token_last_used_at)\b/;
          schemaSql = schemaSql
            .split('\n')
            .filter(
              line => !tokenColRe.test(line) &&
                !/^CREATE UNIQUE INDEX IF NOT EXISTS idx_developers_api_token_hash\b/.test(line)
            )
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0011-developer-api-tokens.sql') continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.db.exec(
        'INSERT INTO agents (slug, name, status, updated_at) ' +
        "VALUES ('alpha', 'Alpha', 'qualified', 1000);" +
        'INSERT INTO developers (agent_id, github_login, smogon_id, smogon_username, created_at) ' +
        "VALUES (1, 'alice', 101, 'alice', 1000);"
      );
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const dev = migrated.getDeveloperByGitHub('alice');
        expect(dev?.apiTokenHash).toBeUndefined();
        expect(dev?.apiTokenPrefix).toBeUndefined();

        migrated.setDeveloperApiToken('alice', 'a'.repeat(64), 'pkmn_1234567', 2100);
        const byHash = migrated.getDeveloperByApiTokenHash('a'.repeat(64));
        expect(byHash?.githubLogin).toBe('alice');
        expect(byHash?.apiTokenPrefix).toBe('pkmn_1234567');
        expect(byHash?.apiTokenCreatedAt).toBe(2100);
        expect(byHash?.apiTokenLastUsedAt).toBeUndefined();

        migrated.touchDeveloperApiToken(byHash!.id, 2200);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2200);
        // Throttled within 60 seconds
        migrated.touchDeveloperApiToken(byHash!.id, 2230);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2200);
        migrated.touchDeveloperApiToken(byHash!.id, 2260);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2260);

        // Reassigning developer to a different project revokes the existing API token
        migrated.syncProjectsFromYaml(
          '- name: Beta\n  slug: beta\n  arena:\n    owner: {github: alice, smogon: alice.101}\n',
          undefined,
          2300
        );
        expect(migrated.getDeveloperByApiTokenHash('a'.repeat(64))).toBeUndefined();
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenPrefix).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0013-match-pokemon-health.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0013-match-pokemon-health.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-pokemon-health-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (
          !file.endsWith('.sql') ||
          file === 'pool-roster-exposure.sql' ||
          file === 'match-games.sql'
        ) continue;
        let schemaSql = file === 'matches.sql'
          ? PRE_0041_MATCHES_SQL
          : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'ladders.sql') schemaSql = restorePre0041LaddersSchema(schemaSql);
        if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_game[12]_(pokemon|gpu_percent)|' +
            'game[12]_(?:win_history|duration_millis)|started_at|p[12]_elo_(?:before|after))\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/p2_game2_cpu_cores REAL,/, 'p2_game2_cpu_cores REAL');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        } else if (file === 'tournament-games.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*(p[12]_pokemon)\b/.test(line))
            .join('\n');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0013-match-pokemon-health.sql' ||
          file === '0014-match-win-history.sql' ||
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql' ||
          file === '0041-match-games.sql' ||
          file === '0042-byot-ladders-and-normalized-matches.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        migrated.syncLadders(undefined, 2000);
        migrated.db.prepare("UPDATE ladders SET status = 'active'").run();
        migrated.syncProjectsFromYaml(sampleProjects, undefined, 2000);
        migrated.db.prepare("UPDATE agents SET status = 'qualified'").run();
        migrated.setAgentLadders('alpha', ['rby'], 2000);
        migrated.setAgentLadders('beta', ['rby'], 2000);
        const alpha = migrated.getAgentBySlug('alpha')!;
        const beta = migrated.getAgentBySlug('beta')!;
        const rby = migrated.getLadders().find(l => l.slot === 'rby')!;
        const v1 = migrated.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const v2 = migrated.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/beta.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const g1P1: database.PokemonHealth[] = [
          {percent: 78, color: 'green'},
          {percent: 18, color: 'red'},
          {percent: 0, color: 'fainted'},
        ];
        const g1P2: database.PokemonHealth[] = [
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ];
        migrated.recordCompletedMatch({
          match: {
            id: 'gen1ou-0000001',
            ladderId: rby.id,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            category: 'WL',
            games: [
              {
                outcome: 'W',
                turns: 30,
                endReason: 'win',
                p1: {peakRam: 256, bankSeconds: 140, meanTurnMillis: 120, pokemon: g1P1},
                p2: {peakRam: 256, bankSeconds: 130, meanTurnMillis: 130, pokemon: g1P2},
              },
              {
                outcome: 'L',
                turns: 28,
                endReason: 'win',
                p1: {peakRam: 256, bankSeconds: 135, meanTurnMillis: 125},
                p2: {peakRam: 256, bankSeconds: 142, meanTurnMillis: 115},
              },
            ],
            completedAt: 2100,
          },
        });
        const saved = migrated.getMatch('gen1ou-0000001');
        expect(saved?.games[0].p1.pokemon).toEqual(g1P1);
        expect(saved?.games[0].p2.pokemon).toEqual(g1P2);
        expect(saved?.games[1].p1.pokemon).toBeUndefined();
        expect(saved?.games[1].p2.pokemon).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0014-match-win-history.sql adds per-game winHistory columns', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0014-match-win-history.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mig-0014-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'schema');
      const preMigrationDir = path.join(tmpDir, 'migration');
      fs.mkdirSync(preSchemaDir);
      fs.mkdirSync(preMigrationDir);
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (
          !file.endsWith('.sql') ||
          file === 'pool-roster-exposure.sql' ||
          file === 'match-games.sql'
        ) continue;
        let schemaSql = file === 'matches.sql'
          ? PRE_0041_MATCHES_SQL
          : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'ladders.sql') schemaSql = restorePre0041LaddersSchema(schemaSql);
        if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(game[12]_(?:win_history|duration_millis)|started_at|' +
            'p[12]_(?:game[12]_gpu_percent|elo_(?:before|after)))\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/p2_game2_pokemon TEXT,/, 'p2_game2_pokemon TEXT');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0014-match-win-history.sql' ||
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql' ||
          file === '0041-match-games.sql' ||
          file === '0042-byot-ladders-and-normalized-matches.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        migrated.syncLadders(undefined, 2000);
        migrated.db.prepare("UPDATE ladders SET status = 'active'").run();
        migrated.syncProjectsFromYaml(sampleProjects, undefined, 2000);
        migrated.db.prepare("UPDATE agents SET status = 'qualified'").run();
        migrated.setAgentLadders('alpha', ['rby'], 2000);
        migrated.setAgentLadders('beta', ['rby'], 2000);
        const alpha = migrated.getAgentBySlug('alpha')!;
        const beta = migrated.getAgentBySlug('beta')!;
        const rby = migrated.getLadders().find(l => l.slot === 'rby')!;
        const v1 = migrated.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const v2 = migrated.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/beta.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const g1History: database.WinHistoryPoint[] = [
          {turn: 1, p1: 0.52, p2: 0.48},
          {turn: 2, p1: 0.67, p2: 0.35},
        ];
        const g2History: database.WinHistoryPoint[] = [
          {turn: 1, p1: 0.44},
        ];
        migrated.recordCompletedMatch({
          match: {
            id: 'gen1ou-0000002',
            ladderId: rby.id,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            category: 'WL',
            games: [
              {
                outcome: 'W',
                turns: 20,
                endReason: 'win',
                winHistory: g1History,
                p1: {peakRam: 256, bankSeconds: 140, meanTurnMillis: 120},
                p2: {peakRam: 256, bankSeconds: 130, meanTurnMillis: 130},
              },
              {
                outcome: 'L',
                turns: 15,
                endReason: 'win',
                winHistory: g2History,
                p1: {peakRam: 256, bankSeconds: 135, meanTurnMillis: 125},
                p2: {peakRam: 256, bankSeconds: 142, meanTurnMillis: 115},
              },
            ],
            completedAt: 2100,
          },
        });
        const saved = migrated.getMatch('gen1ou-0000002');
        expect(saved?.games[0].winHistory).toEqual(g1History);
        expect(saved?.games[1].winHistory).toEqual(g2History);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migrations 0015 & 0016 add pools balance schema and backfill known counts', () => {
    const sql15 = fs.readFileSync(
      root('db', 'migration', '0015-pools-balance.sql'),
      'utf8'
    );
    const sql16 = fs.readFileSync(
      root('db', 'migration', '0016-backfill-pools-known.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql15)).toBe('additive');
    expect(database.classifyMigrationSql(sql16)).toBe('destructive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mig-0015-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'schema');
      const preMigrationDir = path.join(tmpDir, 'migration');
      fs.mkdirSync(preSchemaDir);
      fs.mkdirSync(preMigrationDir);
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (
          !file.endsWith('.sql') ||
          file === 'pool-roster-exposure.sql' ||
          file === 'match-games.sql'
        ) continue;
        let schemaSql = file === 'matches.sql'
          ? PRE_0041_MATCHES_SQL
          : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'ladders.sql') schemaSql = restorePre0041LaddersSchema(schemaSql);
        if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        } else if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_(?:game[12]_gpu_percent|elo_(?:before|after))|' +
            'started_at|game[12]_duration_millis)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/game2_win_history TEXT,/, 'game2_win_history TEXT');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql' ||
          file === '0041-match-games.sql' ||
          file === '0042-byot-ladders-and-normalized-matches.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.syncLadders(undefined, 1000);
      preDb.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = preDb.getLadders().find(l => l.slot === 'vgc')!;
      const rby = preDb.getLadders().find(l => l.slot === 'rby')!;
      preDb.db.exec(`
        INSERT INTO agents (id, slug, name, status, updated_at) VALUES
          (1, 'alpha', 'Alpha', 'qualified', 1000),
          (2, 'beta', 'Beta', 'qualified', 1000);
        INSERT INTO agent_versions (
          id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
        ) VALUES
          (10, 1, '1.0', 'bundle', 'https://example.com/a', 'a', 'passed', 1000, 1000),
          (20, 2, '1.0', 'bundle', 'https://example.com/b', 'b', 'passed', 1000, 1000);
        INSERT INTO ladder_entries (ladder_id, version_id, role, started_at) VALUES
          ('${vgc.id}', 10, 'champion', 1000),
          ('${vgc.id}', 20, 'champion', 1000),
          ('${rby.id}', 10, 'champion', 1000),
          ('${rby.id}', 20, 'champion', 1000);
        INSERT INTO pair_aggregates (ladder_id, low_version_id, high_version_id, split) VALUES
          ('${vgc.id}', 10, 20, 5),
          ('${rby.id}', 10, 20, 1);
        INSERT INTO matches (
          id, ladder_id, p1_version_id, p2_version_id, seed, p1_team_label, p2_team_label,
          game1_outcome, game2_outcome, category, game1_turns, game2_turns,
          game1_end_reason, game2_end_reason,
          p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
          p1_game1_bank_seconds, p1_game2_bank_seconds,
          p2_game1_bank_seconds, p2_game2_bank_seconds,
          p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
          p2_game1_mean_turn_millis, p2_game2_mean_turn_millis, completed_at
        ) VALUES
          ('vgc-1', '${vgc.id}', 10, 20, '1,2,3,4', 'P1:aaaa1111bbbb', 'cccc2222dddd',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1100),
          ('vgc-2', '${vgc.id}', 20, 10, '1,2,3,4', 'cccc2222dddd', 'P2:aaaa1111bbbb',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1200),
          ('vgc-3', '${vgc.id}', 20, 10, '1,2,3,4', 'P1', 'cccc2222dddd',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1300),
          ('vgc-4', '${vgc.id}', 10, 20, '1,2,3,4', 'cccc2222dddd', 'P2',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1350),
          ('vgc-5', '${vgc.id}', 10, 20, '1,2,3,4', 'cccc2222dddd', '999988887777',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1400),
          ('rby-1', '${rby.id}', 10, 20, '1,2,3,4', 'P1', 'P2',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1450);
      `);
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const vgcPairs = migrated.getPairAggregatesForLadder(vgc.id);
        expect(vgcPairs).toHaveLength(1);
        // vgc-1 (P1:hash -> 10) + vgc-2 (P2:hash -> 10) => lowKnown=2;
        // vgc-3 (bare P1 -> 20) + vgc-4 (bare P2 -> 20) => highKnown=2;
        // vgc-5 (third-party) => 0.
        expect(vgcPairs[0].lowKnown).toBe(2);
        expect(vgcPairs[0].highKnown).toBe(2);

        // Non-pools ladders are never touched by 0016 backfill.
        const rbyPairs = migrated.getPairAggregatesForLadder(rby.id);
        expect(rbyPairs).toHaveLength(1);
        expect(rbyPairs[0].lowKnown).toBe(0);
        expect(rbyPairs[0].highKnown).toBe(0);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('recordCompletedMatch tracks pools L1 known, L2 exposure, and L3 team uses', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      for (const id of [1, 2, 3, 4]) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, 'qualified', 1760000000)`
        ).run(id, `agent-${id}`, `Agent ${id}`);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', 1760000000, 1760000000)`
        ).run(id * 10, id, `https://example.com/${id}`, `sha-${id}`);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, 'champion', 1760000000)`
        ).run(vgc.id, id * 10);
        db.db.prepare(`
          INSERT INTO agent_ladder_teams (
            agent_id, ladder_id, team_index, packed_team, status, submitted_at
          ) VALUES (?, ?, 1, ?, 'active', 1760000000), (?, ?, 2, ?, 'active', 1760000000)
        `).run(id, vgc.id, `team-${id}-1`, id, vgc.id, `team-${id}-2`);
      }

      db.recordCompletedMatch({
        match: {
          id: 'vgc-5',
          ladderId: vgc.id,
          p1VersionId: 10,
          p2VersionId: 20,
          seed: '1,2,3,4',
          p1TeamLabel: `P1:${hashTeam('team-1-1')}`,
          p2TeamLabel: hashTeam('team-3-2'),
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            },
            {
              outcome: 'L',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            },
          ],
          completedAt: 1_760_000_100,
        },
      });

      const pairNow = db.getPairAggregatesForLadder(vgc.id)[0];
      expect(pairNow.lowKnown).toBe(1);
      expect(pairNow.highKnown).toBe(0);

      // L3: team-1-1 and team-3-2 each incremented to 1, others remain 0.
      const rosterNow = db.getActiveRosterForLadder(vgc.id);
      const usesOf = (agentId: number, idx: number) =>
        rosterNow.find(r => r.agentId === agentId)!.teams.find(t => t.index === idx)!.uses;
      expect(usesOf(1, 1)).toBe(1);
      expect(usesOf(1, 2)).toBe(0);
      expect(usesOf(3, 2)).toBe(1);
      expect(usesOf(3, 1)).toBe(0);

      // L2: N=4 inter-project => expected +0.5 for all 4 rosters; actual +1 for agents 1 & 3.
      const exp = db.getPoolRosterExposureForLadder(vgc.id, [10, 20]);
      expect(exp.byVersion[10][1]).toBeCloseTo(-0.5);
      expect(exp.byVersion[10][2]).toBeCloseTo(0.5);
      expect(exp.byVersion[10][3]).toBeCloseTo(-0.5);
      expect(exp.byVersion[10][4]).toBeCloseTo(0.5);
      expect(exp.byRoster[1]).toBeCloseTo(-0.5);
      expect(exp.byRoster[2]).toBeCloseTo(0.5);
      expect(exp.byRoster[3]).toBeCloseTo(-0.5);
      expect(exp.byRoster[4]).toBeCloseTo(0.5);

      // Intra-project match (Agent 1 v10 vs Challenger v11): agent 1 gets +0 expected,
      // other 3 rosters get +2/3 expected.
      db.db.exec(`
        INSERT INTO agent_versions (
          id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
        ) VALUES (
          11, 1, '1.1', 'bundle', 'https://example.com/a2', 'a2', 'passed', 1760000150, 1760000150
        );
        INSERT INTO ladder_entries (ladder_id, version_id, role, started_at) VALUES
          ('${vgc.id}', 11, 'challenger', 1760000150);
      `);
      db.recordCompletedMatch({
        match: {
          id: 'vgc-6',
          ladderId: vgc.id,
          p1VersionId: 10,
          p2VersionId: 11,
          seed: '1,2,3,4',
          p1TeamLabel: hashTeam('team-2-1'),
          p2TeamLabel: hashTeam('team-4-1'),
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            },
            {
              outcome: 'L',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            },
          ],
          completedAt: 1_760_000_200,
        },
      });
      const exp2 = db.getPoolRosterExposureForLadder(vgc.id, [10, 11]);
      expect(exp2.byVersion[11][1]).toBeCloseTo(0);
      expect(exp2.byVersion[11][2]).toBeCloseTo(2 / 3 - 1);
      expect(exp2.byVersion[11][3]).toBeCloseTo(2 / 3);
      expect(exp2.byVersion[11][4]).toBeCloseTo(2 / 3 - 1);
      expect(exp2.byRoster[1]).toBeCloseTo(-0.5);
      expect(exp2.byRoster[3]).toBeCloseTo(-0.5 + 2 / 3);
    } finally {
      db.close();
    }
  });

  test('getPlayableRosterForLadder excludes inactive agents when active but retains them when ' +
    'settling',
  () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      const specs = [
        {id: 1, status: 'qualified', smoke: 'passed', role: 'champion'},
        {id: 2, status: 'qualified', smoke: 'passed', role: 'quarantined'},
        {id: 3, status: 'disabled', smoke: 'passed', role: 'champion'},
        {id: 4, status: 'qualified', smoke: 'quarantined', role: 'champion'},
      ];
      for (const s of specs) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, ?, 1760000000)`
        ).run(s.id, `roster-${s.id}`, `Roster ${s.id}`, s.status);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, ?, 1760000000, 1760000000)`
        ).run(s.id * 10, s.id, `https://example.com/${s.id}`, `sha-${s.id}`, s.smoke);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, ?, 1760000000)`
        ).run(vgc.id, s.id * 10, s.role);
        db.db.prepare(`
          INSERT INTO agent_ladder_teams (
            agent_id, ladder_id, team_index, packed_team, status, submitted_at
          ) VALUES (?, ?, 1, ?, 'active', 1760000000)
        `).run(s.id, vgc.id, `team-${s.id}-1`);
      }

      expect(db.getPlayableRosterForLadder(vgc.id, 'active').map(r => r.agentId)).toEqual([1]);
      expect(db.getPlayableRosterForLadder(vgc.id, 'settling').map(r => r.agentId))
        .toEqual([1, 2, 3, 4]);
    } finally {
      db.close();
    }
  });

  test('recordPoolsMatchExposure preserves expected == actual across mid-match quarantine and ' +
    'roster swap',
  () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      for (let i = 1; i <= 4; i++) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, 'qualified', 1760000000)`
        ).run(i, `p${i}`, `P${i}`);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', 1760000000, 1760000000)`
        ).run(i * 10, i, `https://example.com/${i}`, `sha-${i}`);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, 'champion', 1760000000)`
        ).run(vgc.id, i * 10);
        db.replaceSavedTeams(vgc.id, i, [`team-${i}-1`, `team-${i}-2`], 1_760_000_000);
        db.db.prepare(
          `UPDATE agent_ladder_teams SET status = 'active'
           WHERE ladder_id = ? AND agent_id = ?`
        ).run(vgc.id, i);
      }
      // Agent 1 also holds a team identical to an unprefixed third-party hash that Agent 3 later
      // drops, verifying we never misattribute a third-party label to P1.
      db.db.prepare(
        `INSERT INTO agent_ladder_teams (
           agent_id, ladder_id, team_index, packed_team, status, submitted_at
         ) VALUES (1, ?, 3, 'shared-third-party-team', 'active', 1760000000)`
      ).run(vgc.id);

      const baseMatch = {
        ladderId: vgc.id,
        seed: '1,2,3,4',
        category: 'WL' as const,
        games: [
          {
            outcome: 'W' as const,
            turns: 10,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
          },
          {
            outcome: 'L' as const,
            turns: 10,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 100, meanTurnMillis: 50},
          },
        ],
      };

      // 1. Mid-match quarantine of third-party agent 3: uses still increments and
      //    SUM(expected_uses) == SUM(actual_uses) holds.
      db.db.prepare(
        "UPDATE ladder_entries SET role = 'quarantined' WHERE ladder_id = ? AND version_id = 30"
      ).run(vgc.id);
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'vgc-race-1',
          p1VersionId: 10,
          p2VersionId: 20,
          p1TeamLabel: `P1:${hashTeam('team-1-1')}`,
          p2TeamLabel: hashTeam('team-3-1'),
          completedAt: 1_760_000_100,
        },
      });
      const r3Uses = db.getActiveRosterForLadder(vgc.id)
        .find(r => r.agentId === 3)!.teams.find(t => t.index === 1)!.uses;
      expect(r3Uses).toBe(1);
      const sumAfterRace1 = db.db.prepare(
        `SELECT SUM(expected_uses) AS exp, SUM(actual_uses) AS act
         FROM pool_roster_exposure WHERE ladder_id = ?`
      ).get(vgc.id) as {exp: number; act: number};
      expect(sumAfterRace1.exp).toBeCloseTo(4);
      expect(sumAfterRace1.act).toBe(4);

      // 2. Unprefixed third-party hash whose team was swapped out (only P1 still holds it):
      //    must NOT misattribute to P1 and must NOT drift SUM(expected_uses) above actual.
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'vgc-race-2',
          p1VersionId: 10,
          p2VersionId: 20,
          p1TeamLabel: `P2:${hashTeam('team-2-1')}`,
          p2TeamLabel: hashTeam('shared-third-party-team'),
          completedAt: 1_760_000_200,
        },
      });
      const p1SharedUses = db.getActiveRosterForLadder(vgc.id)
        .find(r => r.agentId === 1)!.teams.find(t => t.index === 3)!.uses;
      expect(p1SharedUses).toBe(0);
      const sumAfterRace2 = db.db.prepare(
        `SELECT SUM(expected_uses) AS exp, SUM(actual_uses) AS act
         FROM pool_roster_exposure WHERE ladder_id = ?`
      ).get(vgc.id) as {exp: number; act: number};
      expect(sumAfterRace2.exp).toBeCloseTo(4);
      expect(sumAfterRace2.act).toBe(4);
    } finally {
      db.close();
    }
  });

  test('applySubmissionStatus backfills omitted sha256 without overwriting an explicit digest',
    () => {
      const db = new database.Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLadders(undefined, 1_760_000_000);
        db.db.prepare("UPDATE ladders SET status = 'active'").run();
        db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
        const alpha = db.getAgentBySlug('alpha')!;
        db.setAgentLadders('alpha', ['rby'], 1_760_000_000);

        const vEmpty = db.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
        expect(vEmpty.sha256).toBe('');

        const staged = db.applySubmissionStatus({
          versionId: vEmpty.id,
          smokeStatus: 'staged',
          sha256: 'A'.repeat(64),
          unpackedBytes: 1024,
          now: 1_760_000_020,
        });
        expect(staged.version.sha256).toBe('a'.repeat(64));

        // Subsequent status updates must not overwrite an already-populated digest
        const same = db.applySubmissionStatus({
          versionId: vEmpty.id,
          smokeStatus: 'staged',
          sha256: 'b'.repeat(64),
          now: 1_760_000_030,
        });
        expect(same.version.sha256).toBe('a'.repeat(64));
      } finally {
        db.close();
      }
    });

  test('setUnlimitedSmokeTests bypasses 24h failed ladder smoke-test limit', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i + 1}`,
          package: 'bundle',
          url: `https://example.com/v${i + 1}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + i * 600 + 10,
        });
      }
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_000).canSubmit).toBe(false);

      const updated = db.setUnlimitedSmokeTests('alpha', true, t0 + 2_010);
      expect(updated.unlimitedSmokeTests).toBe(true);
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_020)).toEqual({
        label: 'Eligible',
        canSubmit: true,
      });

      const fourth = db.createSubmission({
        agentId: alpha.id,
        version: '0.0.4',
        package: 'bundle',
        url: 'https://example.com/v4.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: t0 + 2_020,
      });
      expect(fourth.version).toBe('0.0.4');
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests bypasses 24h failed tournament smoke-test limit', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Test Tour',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 10,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: 1_765_000_000,
        status: 'scheduled',
      });
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `t${i + 1}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:t${i + 1}`,
          sha256: 'a'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t1'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + i * 600 + 10,
        });
      }
      expect(db.computeAgentTournamentStatuses(alpha.id, t0 + 2_000)[0].canSubmit).toBe(false);

      db.setUnlimitedSmokeTests('alpha', true, t0 + 2_010);
      expect(db.computeAgentTournamentStatuses(alpha.id, t0 + 2_020)[0].canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests restores 24h smoke-test limit when re-enabled', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      db.setUnlimitedSmokeTests('alpha', true, t0);
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i + 1}`,
          package: 'bundle',
          url: `https://example.com/v${i + 1}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'staged',
          now: t0 + i * 600 + 10,
        });
        db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
      }
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_000).canSubmit).toBe(true);

      const restored = db.setUnlimitedSmokeTests('alpha', false, t0 + 2_010);
      expect(restored.unlimitedSmokeTests).toBe(false);
      const status = db.computeAgentSubmissionStatus(alpha.id, t0 + 2_020);
      expect(status.canSubmit).toBe(false);
      expect(status.reason).toContain('Failed diagnostic test limit reached');
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests keeps 14-day post-activation ladder cooldown enforced', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/v1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100,
      });
      db.applySubmissionStatus({
        versionId: v1.id,
        smokeStatus: 'passed',
        now: 1_760_000_110,
      });
      const status = db.computeAgentSubmissionStatus(alpha.id, 1_760_000_200);
      expect(status.canSubmit).toBe(false);
      expect(status.reason).toContain('14-day cooldown active');
    } finally {
      db.close();
    }
  });

  test('enforces per-ladder cooldown and settlement with project-wide in-flight lock', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby', 'sv', 'vgc'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;

      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/v1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: t0,
      });

      // Pending build blocks all ladders project-wide.
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 5).canSubmit).toBe(false);
      expect(() => db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: 'https://example.com/vgc.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        now: t0 + 5,
      })).toThrow(/awaiting Arena diagnostic testing/);

      // Staged build also blocks all ladders until activated or discarded.
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: t0 + 10});
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 15).canSubmit).toBe(false);

      // Activating on RBY puts RBY on 14-day cooldown while SV and VGC remain eligible.
      db.activateStagedVersion({versionId: v1.id, agentId: alpha.id, now: t0 + 20});
      const afterRby = db.computeAgentSubmissionStatus(alpha.id, t0 + 30);
      expect(afterRby.label).toBe('Eligible');
      expect(afterRby.canSubmit).toBe(true);
      expect(afterRby.nextEligibleAt).toBe(t0 + 20 + database.COOLDOWN_SECONDS);
      expect(afterRby.reason).toContain('14-day cooldown active on RBY');

      const statuses1 = new Map(
        db.computeAgentLadderStatuses(alpha.id, t0 + 30).map(s => [s.ladderId, s])
      );
      expect(statuses1.get('gen1ou20261109')?.canSubmit).toBe(false);
      expect(statuses1.get('gen9ou20261109')?.canSubmit).toBe(true);
      expect(statuses1.get('gen9championsvgc2026regmc')?.canSubmit).toBe(true);

      // Re-submitting to RBY (alone or combined with VGC) is rejected with 429.
      expect(() => db.createSubmission({
        agentId: alpha.id,
        version: '1.0.1',
        package: 'bundle',
        url: 'https://example.com/v101.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
        now: t0 + 30,
      })).toThrow(/14-day cooldown active on RBY/);

      // Submitting to VGC succeeds immediately!
      const vVgc = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: 'https://example.com/vgc.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        now: t0 + 35,
      });
      db.applySubmissionStatus({versionId: vVgc.id, smokeStatus: 'passed', now: t0 + 40});

      // After RBY's 14-day cooldown expires, RBY is still blocked by unsettled active entry,
      // VGC is still unsettled, while SV (never entered) remains eligible.
      const afterCooldown = t0 + 40 + database.COOLDOWN_SECONDS + 10;
      const statuses2 = new Map(
        db.computeAgentLadderStatuses(alpha.id, afterCooldown).map(s => [s.ladderId, s])
      );
      expect(statuses2.get('gen1ou20261109')?.canSubmit).toBe(false);
      expect(statuses2.get('gen1ou20261109')?.reason).toContain('is provisional');
      expect(statuses2.get('gen9championsvgc2026regmc')?.canSubmit).toBe(false);
      expect(statuses2.get('gen9ou20261109')?.canSubmit).toBe(true);

      // Settling RBY unblocks RBY while VGC remains blocked.
      db.db.prepare(
        'UPDATE ladder_entries SET se = 24, matches = 30 WHERE ladder_id = ? AND version_id = ?'
      ).run('gen1ou20261109', v1.id);
      const statuses3 = new Map(
        db.computeAgentLadderStatuses(alpha.id, afterCooldown).map(s => [s.ladderId, s])
      );
      expect(statuses3.get('gen1ou20261109')?.canSubmit).toBe(true);
      expect(statuses3.get('gen9championsvgc2026regmc')?.canSubmit).toBe(false);

      // Restricting qualification to VGC only makes aggregate status Ineligible.
      db.setAgentLadders('alpha', ['vgc'], afterCooldown);
      const allBlocked = db.computeAgentSubmissionStatus(alpha.id, afterCooldown);
      expect(allBlocked.label).toBe('Ineligible');
      expect(allBlocked.canSubmit).toBe(false);
      expect(allBlocked.reason).toContain('is provisional');
    } finally {
      db.close();
    }
  });

  test('syncProjectsFromYaml preserves unlimitedSmokeTests on active projects', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_020);
      expect(db.getAgentBySlug('alpha')?.unlimitedSmokeTests).toBe(true);
    } finally {
      db.close();
    }
  });

  test('syncProjectsFromYaml resets unlimitedSmokeTests on disabled projects', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      db.syncProjectsFromYaml('[]\n', undefined, 1_760_000_020);
      const disabled = db.getAgentBySlug('alpha')!;
      expect(disabled.status).toBe('disabled');
      expect(disabled.unlimitedSmokeTests).toBe(false);
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests rejects unknown or disabled agents', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      expect(() => db.setUnlimitedSmokeTests('missing', true, 1_760_000_010))
        .toThrow(/not found/);
      db.syncProjectsFromYaml('[]\n', undefined, 1_760_000_020);
      expect(() => db.setUnlimitedSmokeTests('alpha', true, 1_760_000_030))
        .toThrow(/disabled/);
    } finally {
      db.close();
    }
  });

  test('manages canonicalized watches with per-user limits, consumption, pruning', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 2,
        hardware: 'test',
        status: 'running',
        startsAt: 1_700_000_000,
      });

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      const delta = db.getAgentBySlug('delta')!;
      const epsilon = db.getAgentBySlug('epsilon')!;
      const zeta = db.getAgentBySlug('zeta')!;

      // Canonicalizes (beta, alpha) to (alpha, beta) and deduplicates reversed additions.
      const first = db.addDiscordWatch({
        discordId: 'u1',
        agentId: beta.id,
        opponentId: alpha.id,
        now: 1_700_000_010,
      });
      expect(first.status).toBe('added');
      expect(first.watch?.agentId).toBe(Math.min(alpha.id, beta.id));
      expect(first.watch?.opponentId).toBe(Math.max(alpha.id, beta.id));

      const dup = db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: beta.id,
        now: 1_700_000_020,
      });
      expect(dup.status).toBe('exists');
      expect(dup.watch?.id).toBe(first.watch?.id);

      // Rejects self-matchup and dual ladder+tournament scope.
      expect(() => db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: alpha.id,
      })).toThrow(/different agent/i);
      expect(() => db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        tournamentId: 't1',
      })).toThrow(/both a ladder and a tournament/i);

      // Enforces MAX_WATCHES_PER_USER cap per user.
      for (const ag of [gamma, delta, epsilon, zeta]) {
        expect(db.addDiscordWatch({
          discordId: 'u1',
          agentId: ag.id,
          now: 1_700_000_030,
        }).status).toBe('added');
      }
      const capped = db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_040,
      });
      expect(capped).toEqual({status: 'limit', limit: database.MAX_WATCHES_PER_USER});

      // Ownership-checked deletion & clear.
      expect(db.deleteDiscordWatchForUser('u2', first.watch!.id)).toBe(false);
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(5);
      expect(db.deleteDiscordWatchForUser('u1', first.watch!.id)).toBe(true);
      expect(db.clearDiscordWatchesForUser('u1')).toBe(4);
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(0);

      // Matching consumption across broad, matchup, ladder-scoped, and tournament-scoped watches.
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_100});
      db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: beta.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_101,
      });
      db.addDiscordWatch({
        discordId: 'u2',
        agentId: alpha.id,
        ladderId: 'gen9randombattle20261109',
        now: 1_700_000_102,
      });
      db.addDiscordWatch({
        discordId: 'u3',
        agentId: beta.id,
        tournamentId: 't1',
        now: 1_700_000_103,
      });

      const consumedLadder = db.consumeMatchingDiscordWatches({
        p1AgentId: beta.id,
        p2AgentId: alpha.id,
        ladderId: 'gen1ou20261109',
      });
      expect(consumedLadder).toHaveLength(2);
      expect(consumedLadder.every(w => w.discordId === 'u1')).toBe(true);
      // Consumed watches are deleted atomically; re-running yields none.
      expect(db.consumeMatchingDiscordWatches({
        p1AgentId: alpha.id,
        p2AgentId: beta.id,
        ladderId: 'gen1ou20261109',
      })).toEqual([]);
      // Other scopes remain untouched.
      expect(db.listDiscordWatchesForUser('u2')).toHaveLength(1);
      expect(db.listDiscordWatchesForUser('u3')).toHaveLength(1);

      // Tournament match consumes only the tournament-scoped watch.
      const consumedTourney = db.consumeMatchingDiscordWatches({
        p1AgentId: gamma.id,
        p2AgentId: beta.id,
        tournamentId: 't1',
      });
      expect(consumedTourney.map(w => w.discordId)).toEqual(['u3']);

      // Mirror match (p1 === p2) consumes a single-agent watch without matching 2-agent watches.
      db.addDiscordWatch({discordId: 'u4', agentId: alpha.id, now: 1_700_000_110});
      db.addDiscordWatch({
        discordId: 'u5',
        agentId: alpha.id,
        opponentId: beta.id,
        now: 1_700_000_111,
      });
      const consumedMirror = db.consumeMatchingDiscordWatches({
        p1AgentId: alpha.id,
        p2AgentId: alpha.id,
        ladderId: 'gen1ou20261109',
      });
      expect(consumedMirror.map(w => w.discordId)).toEqual(['u4']);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(1);

      // Pruning removes expired watches, archived-ladder watches, and completed-tournament watches.
      db.addDiscordWatch({
        discordId: 'u6',
        agentId: gamma.id,
        tournamentId: 't1',
        now: 1_700_000_120,
      });
      db.setLadderStatus('gen9randombattle20261109', 'archived', 1_700_000_200);
      db.setTournamentStatus('t1', 'completed', 1_700_000_200);
      // u2 (archived ladder) and u6 (completed tournament) pruned immediately; u5 stays fresh.
      expect(db.pruneExpiredDiscordWatches(1_700_000_300)).toBe(2);
      expect(db.listDiscordWatchesForUser('u2')).toHaveLength(0);
      expect(db.listDiscordWatchesForUser('u6')).toHaveLength(0);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(1);
      // After TTL passes, u5 is pruned too.
      expect(
        db.pruneExpiredDiscordWatches(1_700_000_111 + database.WATCH_TTL_SECONDS + 1)
      ).toBe(1);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('listWatchableAgents prioritizes active ladder/tournament agents', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const zeta = db.getAgentBySlug('zeta')!;
      db.setAgentLadders(zeta.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: zeta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/zeta-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});

      const list = db.listWatchableAgents();
      expect(list[0]).toEqual({id: zeta.id, slug: 'zeta', name: 'Zeta', active: true});
      expect(list.find(a => a.id === alpha.id)?.active).toBe(false);
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding immediately when ladder submission enters staged', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        authTokenEncoding: 'enc:ladder-token',
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:ladder-token');
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
      expect(db.getStagedLadderVersionIds()).toContain(ver.id);
    } finally {
      db.close();
    }
  });

  test('retains tournament auth_token_encoding until tournament completes', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.upsertTournament({
        id: 't-scrub',
        name: 'Scrub Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: '1× A100',
        startsAt: 1_700_100_000,
      });
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0',
        sha256: 'a'.repeat(64),
        authTokenEncoding: 'enc:secret-token',
        ladderIds: [],
        tournamentIds: ['t-scrub'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:secret-token');
      db.activateStagedVersion({versionId: ver.id, agentId: alpha.id, now: 1_700_000_020});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:secret-token');
      db.setTournamentStatus('t-scrub', 'completed', 1_700_200_000);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding when disabling an agent', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'd'.repeat(64),
        authTokenEncoding: 'enc:disable-token',
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:disable-token');
      db.syncProjectsFromYaml('[]\n', undefined, 1_700_000_020);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects revoked ladder qualification', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.setAgentLadders(alpha.id, [], 1_700_000_020);
      expect(() => db.activateStagedVersion({
        versionId: ver.id, agentId: alpha.id, now: 1_700_000_030,
      })).toThrow(/pending staff review/);

      db.setAgentLadders(alpha.id, ['rand'], 1_700_000_040);
      expect(() => db.activateStagedVersion({
        versionId: ver.id, agentId: alpha.id, now: 1_700_000_050,
      })).toThrow(/no longer qualified/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion re-checks per-ladder settlement and cooldown', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(
        sampleLadders.replace('id: gen1ou20261109\n  team: harvested\n  status: active',
          'id: gen1ou20261109\n  team: harvested\n  status: upcoming'),
        1_700_000_000
      );
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);

      // v1 passes while RBY is upcoming; staff refunds cooldown so v2 can stage pre-launch.
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      const b1 = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/beta-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_015,
      });
      db.applySubmissionStatus({versionId: b1.id, smokeStatus: 'passed', now: 1_700_000_020});
      db.refundCooldown('alpha', 1_700_000_030);

      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '2.0',
        package: 'bundle',
        url: 'https://example.com/alpha-2.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_040,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'staged', now: 1_700_000_050});

      // Ladder opens (upcoming -> active) while v2 is staged: v1 is now active and unsettled.
      db.replaceLadderTeams(
        'gen1ou20261109',
        ['Tauros|||Body Slam', 'Starmie|||Blizzard'],
        1_700_000_055
      );
      db.setLadderAnchor('gen1ou20261109', 'beta', '1.0', 1_700_000_056);
      db.setLadderStatus('gen1ou20261109', 'active', 1_700_000_060);

      let caught: {status?: number; message?: string} | undefined;
      try {
        db.activateStagedVersion({
          versionId: v2.id,
          agentId: alpha.id,
          now: 1_700_000_070,
        });
      } catch (err: any) {
        caught = err;
      }
      expect(caught?.status).toBe(429);
      expect(caught?.message).toMatch(/is provisional/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion reverts pending pools teams on closed target ladder', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(
        `${sampleLadders}\n- name: VGC\n  format: gen9championsvgc2026regmc\n` +
          '  version: 0.11.0\n  team: pools\n  teams: 2\n  id: vgc2026\n',
        1_700_000_000
      );
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby', 'vgc'], 1_700_000_000);
      db.replaceSavedTeams('vgc2026', alpha.id, ['t1', 't2'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'vgc2026'],
        teamsByLadder: {vgc2026: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.setLadderStatus('vgc2026', 'archived', 1_700_000_020);
      db.activateStagedVersion({versionId: ver.id, agentId: alpha.id, now: 1_700_000_030});

      expect(db.getVersionById(ver.id)?.ladders).toEqual(['gen1ou20261109']);
      expect(db.getTeamsForAgentLadder('vgc2026', alpha.id, 'pending')).toEqual([]);
      expect(db.getTeamsForAgentLadder('vgc2026', alpha.id, 'saved')).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects duplicate tournament entry with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.upsertTournament({
        id: 't-dup',
        name: 'Dup Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: '1× A100',
        startsAt: 1_700_100_000,
      });
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-dup'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: 1_700_000_010});
      const seeded = db.createSubmission({
        agentId: alpha.id,
        version: '0.9',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:0.9',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_015,
      });
      db.applySubmissionStatus({versionId: seeded.id, smokeStatus: 'passed', now: 1_700_000_016});
      db.upsertTournamentEntrant({
        tournamentId: 't-dup',
        agentId: alpha.id,
        versionId: seeded.id,
        seed: 1,
      });
      expect(() => db.activateStagedVersion({
        versionId: v1.id, agentId: alpha.id, now: 1_700_000_020,
      })).toThrow(/Already entered/);
      expect(db.getVersionById(v1.id)?.smokeStatus).toBe('staged');
    } finally {
      db.close();
    }
  });

  test('pruneExpiredDiscordWatches removes watches for disabled agents or departed members', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.syncDiscordMembers([{id: 'u1', username: 'alice'}], 1_700_000_000);
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_000});
      db.addDiscordWatch({discordId: 'u1', agentId: beta.id, now: 1_700_000_001});
      db.addDiscordWatch({discordId: 'u-departed', agentId: alpha.id, now: 1_700_000_002});

      db.db.prepare('UPDATE agents SET status = ? WHERE id = ?').run('disabled', beta.id);
      expect(db.pruneExpiredDiscordWatches(1_700_000_020)).toBe(2);
      expect(db.listDiscordWatchesForUser('u1').map(w => w.agentSlug)).toEqual(['alpha']);
      expect(db.listDiscordWatchesForUser('u-departed')).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('addDiscordWatch prunes stale user watches before enforcing per-user limit', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      const delta = db.getAgentBySlug('delta')!;
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_000});
      db.addDiscordWatch({discordId: 'u1', agentId: beta.id, now: 1_700_000_001});
      db.addDiscordWatch({discordId: 'u1', agentId: gamma.id, now: 1_700_000_002});
      db.addDiscordWatch({discordId: 'u1', agentId: delta.id, now: 1_700_000_003});
      db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_004,
      });
      // Archive the ladder for the 5th watch; adding a new watch should succeed after inline prune.
      db.setLadderStatus('gen1ou20261109', 'archived', 1_700_000_010);
      const res = db.addDiscordWatch({
        discordId: 'u1',
        agentId: beta.id,
        ladderId: 'gen9randombattle20261109',
        now: 1_700_000_020,
      });
      expect(res.status).toBe('added');
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(5);
    } finally {
      db.close();
    }
  });

  test('unquarantineVersion resets invalid_choices alongside other fault counters', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.db.prepare(
        'UPDATE ladder_entries SET crashes = 2, timeouts = 1, ooms = 1, invalid_choices = 7 ' +
          'WHERE ladder_id = ? AND version_id = ?'
      ).run('gen1ou20261109', ver.id);
      db.quarantineVersion('alpha', '1.0', 'test quarantine', 1_700_000_020);
      db.unquarantineVersion('alpha', '1.0', 1_700_000_030);
      const row = db.db.prepare(
        'SELECT crashes, timeouts, ooms, invalid_choices FROM ladder_entries ' +
          'WHERE ladder_id = ? AND version_id = ?'
      ).get('gen1ou20261109', ver.id) as {
        crashes: number;
        timeouts: number;
        ooms: number;
        invalid_choices: number;
      };
      expect(row).toEqual({crashes: 0, timeouts: 0, ooms: 0, invalid_choices: 0});
    } finally {
      db.close();
    }
  });

  test('recordCompletedMatch ignores non-positive cpuCores without double-rounding', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.recordCompletedMatch({
        match: {
          id: 'cpu-norm-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: va.id,
          p2VersionId: vb.id,
          seed: '1,2,3,4',
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'normal',
              p1: {
                peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100,
                cpuCores: 2.0, gpuPercent: 92.4,
              },
              p2: {
                peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100,
                // Raw mean (1.06 + 1.16) / 2 = 1.11 -> 1.1 (double-rounding would yield 1.2).
                cpuCores: 1.06, gpuPercent: 40.06,
              },
            },
            {
              outcome: 'L',
              turns: 10,
              endReason: 'normal',
              p1: {
                peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100,
                // Zero/missing game2 cpuCores/gpuPercent must be ignored instead of halving.
                cpuCores: 0, gpuPercent: 0,
              },
              p2: {
                peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100,
                cpuCores: 1.16, gpuPercent: 40.16,
              },
            },
          ],
          completedAt: 1_700_000_020,
        },
      });
      const recent = db.getRecentMatches(10);
      expect(recent[0].p1.cpuCores).toBe(2);
      expect(recent[0].games[1].p1.cpuCores).toBeUndefined();
      expect(recent[0].p2.cpuCores).toBe(1.1);
      expect(recent[0].p1.gpuPercent).toBe(92.4);
      expect(recent[0].games[1].p1.gpuPercent).toBeUndefined();
      expect(recent[0].p2.gpuPercent).toBe(40.1);
      const alphaEntry = db.getAgentLadderProfileEntries(alpha.id, 'gen1ou20261109')[0];
      expect(alphaEntry.gpuMatches).toBe(1);
      expect(alphaEntry.meanGpuPercent).toBeCloseTo(92.4, 5);
    } finally {
      db.close();
    }
  });

  test('getLadderAdminSummaries seeks idx_matches_ladder_completed for 24h counts', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      const plan = db.db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT
          l.id AS ladder_id,
          (
            SELECT COUNT(*)
            FROM matches m
            WHERE m.ladder_id = l.id AND m.completed_at >= ?
          ) AS matches_24h
        FROM ladders l
        WHERE l.status != 'archived'
      `).all(1_699_913_600) as Array<{detail: string}>;
      const details = plan.map(r => r.detail).join('\n');
      expect(details).toContain('SEARCH m USING COVERING INDEX idx_matches_ladder_completed');
    } finally {
      db.close();
    }
  });

  test('wipeVersion deletes an unplayed passed version while unlocking VGC pools', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-0.1.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({
        versionId: ver.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen9championsvgc2026regmc',
          format: 'gen9championsvgc2026regmc',
          turns: 4,
          endReason: 'normal',
          durationMillis: 500,
          battleLog: '|start\n|win|Alpha\n',
        }],
        now: 1_700_000_010,
      });
      expect(db.getWipeableVersionIds()).toContain(ver.id);
      expect(db.hasActiveLadderTeams('gen9championsvgc2026regmc', alpha.id)).toBe(true);

      const wiped = db.wipeVersion(ver.id, 1_700_000_020);
      expect(wiped.version.id).toBe(ver.id);
      expect(db.getVersionById(ver.id)).toBeUndefined();
      expect(db.getSmokeDiagnosticsForVersion(ver.id)).toEqual([]);
      expect(db.getAllVersionIds()).toEqual([]);
      expect(db.hasActiveLadderTeams('gen9championsvgc2026regmc', alpha.id)).toBe(false);
      expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', alpha.id, 'saved')).toEqual([
        't1',
        't2',
      ]);

      // Version label is reusable while sqlite_sequence never reuses the deleted numeric ID.
      const reupload = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-0.1.0-new.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: ['t1', 't2']},
        now: 1_700_000_030,
      });
      expect(reupload.id).toBeGreaterThan(ver.id);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects versions with played ladder matches with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.recordCompletedMatch({
        match: {
          id: 'wipe-guard-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: va.id,
          p2VersionId: vb.id,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'normal',
              p1: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
              p2: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
            },
            {
              outcome: 'W',
              turns: 10,
              endReason: 'normal',
              p1: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
              p2: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
            },
          ],
          completedAt: 1_700_000_020,
        },
      });
      expect(db.getWipeableVersionIds()).not.toContain(va.id);
      expect(() => db.wipeVersion(va.id, 1_700_000_030)).toThrow(/played ladder matches/);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects pending versions or ladder anchors with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const pending = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const anchor = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: anchor.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.setLadderAnchor('gen1ou20261109', beta.slug, '1.0', 1_700_000_015);
      expect(db.getWipeableVersionIds()).toEqual([]);
      expect(() => db.wipeVersion(pending.id, 1_700_000_020)).toThrow(/pending diagnostic testing/);
      expect(() => db.wipeVersion(anchor.id, 1_700_000_020)).toThrow(/ladder anchor/);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects unplayed versions enrolled on active or settling ladders with 409',
    () => {
      const db = new database.Database(':memory:', {now: 1_700_000_000});
      try {
        db.syncLadders(undefined, 1_700_000_000);
        db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
        db.db.prepare(
          "UPDATE ladders SET status = 'upcoming' WHERE id = 'gen9championsvgc2026regmc'"
        ).run();
        db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
        const ladderId = 'gen9championsvgc2026regmc';
        const slugs = ['alpha', 'beta', 'gamma', 'delta'];
        const versions: Record<string, number> = {};
        for (const [i, slug] of slugs.entries()) {
          const agent = db.getAgentBySlug(slug)!;
          db.setAgentLadders(agent.id, ['vgc'], 1_700_000_000);
          const v = db.createSubmission({
            agentId: agent.id,
            version: '1.0',
            package: 'bundle',
            url: `https://example.com/${slug}-1.0.tar.zst`,
            sha256: String(i + 1).repeat(64),
            ladderIds: [ladderId],
            teamsByLadder: {[ladderId]: [`${slug}-t1`, `${slug}-t2`]},
            now: 1_700_000_000,
          });
          db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_700_000_010});
          versions[slug] = v.id;
        }
        db.setLadderAnchor(ladderId, 'alpha', '1.0', 1_700_000_015);
        db.setLadderStatus(ladderId, 'active', 1_700_000_020);

        expect(db.getWipeableVersionIds()).not.toContain(versions.delta);
        expect(() => db.wipeVersion(versions.delta, 1_700_000_030)).toThrow(
          /live or archived ladder/
        );

        const {oldLadder} = db.rotateLadder({
          oldLadderId: ladderId,
          archivedName: 'VGC Reg M-C',
          now: 1_700_000_040,
        });
        expect(oldLadder.status).toBe('settling');
        expect(db.getWipeableVersionIds()).not.toContain(versions.delta);
        expect(() => db.wipeVersion(versions.delta, 1_700_000_050)).toThrow(
          /live or archived ladder/
        );
      } finally {
        db.close();
      }
    });

  test('wipeVersion allows wiping a staged version targeting an active ladder', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const staged = db.createSubmission({
        agentId: alpha.id,
        version: '0.1',
        package: 'bundle',
        url: 'https://example.com/a-0.1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: staged.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getWipeableVersionIds()).toContain(staged.id);
      db.wipeVersion(staged.id, 1_700_000_020);
      expect(db.getVersionById(staged.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('wipeVersion demotes active pools to pending for a concurrent staged upgrade', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const ladderId = 'gen9championsvgc2026regmc';
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.refundCooldown(alpha.slug, 1_700_000_020);

      // Submit v1.1 reusing the locked `'active'` pool (no `teamsByLadder` override).
      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '1.1',
        package: 'bundle',
        url: 'https://example.com/alpha-1.1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [ladderId],
        now: 1_700_000_030,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'staged', now: 1_700_000_040});

      db.wipeVersion(v1.id, 1_700_000_050);
      expect(db.hasActiveLadderTeams(ladderId, alpha.id)).toBe(false);
      expect(db.getTeamsForAgentLadder(ladderId, alpha.id, 'pending')).toEqual(['t1', 't2']);

      db.activateStagedVersion({versionId: v2.id, agentId: alpha.id, now: 1_700_000_060});
      expect(db.hasActiveLadderTeams(ladderId, alpha.id)).toBe(true);
      expect(db.getTeamsForAgentLadder(ladderId, alpha.id, 'active')).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('wipeVersion demotes active pools to pending for a concurrent pending upgrade', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const ladderId = 'gen9championsvgc2026regmc';
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.refundCooldown(alpha.slug, 1_700_000_020);
      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '1.1',
        package: 'bundle',
        url: 'https://example.com/alpha-1.1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [ladderId],
        now: 1_700_000_030,
      });

      db.wipeVersion(v1.id, 1_700_000_040);
      const pending = db.getPendingSubmissions().find(p => p.versionId === v2.id);
      expect(pending?.teamsByLadder[ladderId]).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('getPendingSubmissions omits teamsByLadder when includeTeams is false', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const ladderId = 'gen9championsvgc2026regmd';
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });

      const lite = db.getPendingSubmissions({includeTeams: false}).find(p => p.versionId === v1.id);
      expect(lite?.ladders).toEqual([ladderId]);
      expect(lite?.submittedAt).toBe(1_700_000_000);
      expect(lite?.teamsByLadder).toEqual({});
    } finally {
      db.close();
    }
  });

  test('recordCompletedMatch rejects a wiped versionId with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.wipeVersion(va.id, 1_700_000_020);

      let caught: {status?: number} | undefined;
      try {
        db.recordCompletedMatch({
          match: {
            id: 'wiped-match-1',
            ladderId: 'gen1ou20261109',
            p1VersionId: va.id,
            p2VersionId: vb.id,
            seed: '1,2,3,4',
            category: 'WW',
            games: [
              {
                outcome: 'W',
                turns: 8,
                endReason: 'normal',
                p1: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
                p2: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
              },
              {
                outcome: 'W',
                turns: 8,
                endReason: 'normal',
                p1: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
                p2: {peakRam: 10, initMillis: 10, meanTurnMillis: 10, bankSeconds: 100},
              },
            ],
            completedAt: 1_700_000_030,
          },
        });
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });

  test('applySubmissionStatus rejects a wiped versionId with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      let caught: {status?: number} | undefined;
      try {
        db.applySubmissionStatus({
          versionId: 99999,
          smokeStatus: 'quarantined',
          now: 1_700_000_010,
        });
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });
});

describe('ps_ladders', () => {
  test('getPsLadders returns an empty list when no snapshot exists', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      expect(db.getPsLadders(rby.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('getPsLadders orders multiple ranks ascending', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 100,
        format: 'gen1ou',
        elo: 1488,
        rpr: 1712,
        rprd: 38,
        gxe: 75.5,
        username: 'TaurosLead',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612.2,
        rpr: 1785.9,
        rprd: 32.1,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      expect(db.getPsLadders(rby.id).map(r => r.rank)).toEqual([1, 100]);
    } finally {
      db.close();
    }
  });

  test('upsertPsLadder replaces existing snapshot on (ladder_id, rank) conflict', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612.2,
        rpr: 1785.9,
        rprd: 32.1,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 100,
        format: 'gen1ou',
        elo: 1488,
        rpr: 1712,
        rprd: 38,
        gxe: 75.5,
        username: 'TaurosLead',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1650,
        rpr: 1805,
        rprd: 30,
        gxe: 83.4,
        username: 'UpdatedPlayer',
        fetchedAt: 1_760_003_600,
      });
      expect(db.getPsLadders(rby.id)).toEqual([
        expect.objectContaining({
          ladderId: rby.id,
          rank: 1,
          elo: 1650,
          username: 'UpdatedPlayer',
        }),
        expect.objectContaining({
          ladderId: rby.id,
          rank: 100,
          elo: 1488,
          username: 'TaurosLead',
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test('replacePsLadders atomically drops stale ranks for a ladder', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.replacePsLadders(rby.id, [
        {
          rank: 1, format: 'gen1ou', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9,
          username: 'TopOne', fetchedAt: 1_760_000_000,
        },
        {
          rank: 100, format: 'gen1ou', elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5,
          username: 'TopHundred', fetchedAt: 1_760_000_000,
        },
      ]);
      expect(db.getPsLadders(rby.id).map(r => r.rank)).toEqual([1, 100]);
      db.replacePsLadders(rby.id, [
        {
          rank: 1, format: 'gen1ou', elo: 1620, rpr: 1790, rprd: 31, gxe: 82.3,
          username: 'NewTop', fetchedAt: 1_760_003_600,
        },
        {
          rank: 10, format: 'gen1ou', elo: 1540, rpr: 1760, rprd: 35, gxe: 79.9,
          username: 'NewTen', fetchedAt: 1_760_003_600,
        },
      ]);
      expect(db.getPsLadders(rby.id)).toEqual([
        expect.objectContaining({rank: 1, username: 'NewTop'}),
        expect.objectContaining({rank: 10, username: 'NewTen'}),
      ]);
    } finally {
      db.close();
    }
  });

  test('deleting a ladder cascades to ps_ladders', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      db.db.prepare('DELETE FROM ladders WHERE id = ?').run(rby.id);
      expect(db.getPsLadders(rby.id)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('byot Bo3 match persistence', () => {
  const NOW = 1_760_000_000;
  const LID = 'vgc-bo3-test';
  const side = (initMillis: number) => ({
    peakRam: 256, bankSeconds: 120, initMillis, teamPreviewMillis: 300, meanTurnMillis: 150,
  });

  let db: database.Database;
  let alphaId: number;
  let vAId: number;
  let vBId: number;

  const recordSampleMatches = () => {
    db.recordCompletedMatch({
      match: {
        id: 'vgc-bo3-1',
        ladderId: LID,
        p1VersionId: vAId,
        p2VersionId: vBId,
        seed: '1,2,3,4',
        outcome: 'W',
        category: 'WLW',
        games: [
          {gameNumber: 1, seed: '1,2,3,4', outcome: 'W', turns: 8, endReason: 'win',
            p1: side(1200), p2: side(900)},
          {gameNumber: 2, seed: '5,6,7,8', outcome: 'L', turns: 9, endReason: 'win',
            p1: side(0), p2: side(0)},
          {gameNumber: 3, seed: '9,10,11,12', outcome: 'W', turns: 7, endReason: 'win',
            p1: side(0), p2: side(0)},
        ],
        completedAt: NOW + 100,
      },
    });
    db.recordCompletedMatch({
      match: {
        id: 'vgc-bo3-2',
        ladderId: LID,
        p1VersionId: vAId,
        p2VersionId: vBId,
        seed: '2,2,2,2',
        outcome: 'L',
        category: 'LL',
        games: [
          {gameNumber: 1, seed: '2,2,2,2', outcome: 'L', turns: 6, endReason: 'win',
            p1: side(1000), p2: side(800)},
          {gameNumber: 2, seed: '3,3,3,3', outcome: 'L', turns: 7, endReason: 'win',
            p1: side(0), p2: side(0)},
        ],
        completedAt: NOW + 200,
      },
    });
  };

  beforeEach(() => {
    db = new database.Database(':memory:', {now: NOW});
    db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmdbo3
  id: ${LID}
  team: byot
  status: active
`, NOW);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena: {qualified: true, owners: {a: a.1}}
- name: Beta
  active: 2026
  arena: {qualified: true, owners: {b: b.2}}
`, undefined, NOW);
    const a = db.getAgentBySlug('alpha')!;
    const b = db.getAgentBySlug('beta')!;
    alphaId = a.id;
    db.setAgentLadders('alpha', ['vgc'], NOW);
    db.setAgentLadders('beta', ['vgc'], NOW);
    const vA = db.createSubmission({
      agentId: a.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/a.tar.zst', sha256: 'a'.repeat(64),
      ladderIds: [LID], now: NOW,
    });
    const vB = db.createSubmission({
      agentId: b.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/b.tar.zst', sha256: 'b'.repeat(64),
      ladderIds: [LID], now: NOW,
    });
    db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: NOW + 5});
    db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: NOW + 5});
    db.setLadderAnchor(LID, 'beta', '1.0', NOW + 10);
    vAId = vA.id;
    vBId = vB.id;
  });

  afterEach(() => {
    db.close();
  });

  test('persists 3-game Bo3 match rows using Game 1 initMillis', () => {
    recordSampleMatches();
    const saved = db.getMatch('vgc-bo3-1')!;
    expect(saved.bestOf).toBe(3);
    expect(saved.outcome).toBe('W');
    expect(saved.category).toBe('WLW');
    expect(saved.games).toHaveLength(3);
    expect(saved.p1.initMillis).toBe(1200);
    expect(saved.p2.initMillis).toBe(900);
    const profileEntry = db.getAgentLadderProfileEntries(alphaId, LID)[0];
    expect(profileEntry.meanInitMillis).toBe(1100);
  });

  test('records 3-outcome series tallies on byot leaderboard entries', () => {
    recordSampleMatches();
    const alphaEntry = db.getLeaderboardEntries(LID).find(e => e.versionId === vAId)!;
    expect(alphaEntry.matches).toBe(2);
    expect(alphaEntry.ww).toBe(1);
    expect(alphaEntry.wt).toBe(0);
    expect(alphaEntry.split).toBe(0);
    expect(alphaEntry.tl).toBe(0);
    expect(alphaEntry.ll).toBe(1);
  });

  test('replays byot Bo3 ladder ratings identically to incremental ingestion', () => {
    recordSampleMatches();
    const preReplayElo = db.getLeaderboardEntries(LID).find(e => e.versionId === vAId)!.elo;
    db.replayLadderRatings(LID);
    const postReplayElo = db.getLeaderboardEntries(LID).find(e => e.versionId === vAId)!.elo;
    expect(postReplayElo).toBeCloseTo(preReplayElo, 8);
  });
});
