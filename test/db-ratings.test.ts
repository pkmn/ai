import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as database from '../db';
import {runPkmnCli} from '../tools/pkmn';

describe('tournament standings', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncProjectsFromYaml(`
- name: Entrant A
  active: 2026
  arena:
    owners:
      ea: ea.101
- name: Entrant B
  active: 2026
  arena:
    owners:
      eb: eb.102
- name: Entrant C
  active: 2026
  arena:
    owners:
      ec: ec.103
`, undefined, 1_760_000_300);
    db.upsertTournament({
      id: 'sf-test',
      name: 'SF Tiebreak',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_780_000_000,
      status: 'scheduled',
      gamesPerMatchup: 2,
      parallelTables: 2,
      hardware: 'L4',
    });
    const entVers = ['entrant-a', 'entrant-b', 'entrant-c'].map((slug, idx) => {
      const ag = db.getAgentBySlug(slug)!;
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'oci',
        url: `ghcr.io/pkmn/${slug}:1.0.0`,
        sha256: String(idx + 3).repeat(64),
        ladderIds: [],
        tournamentIds: ['sf-test'],
        now: 1_760_000_310 + idx,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_000_320});
      return sub;
    });

    const rrGames: Array<[number, number, 'W' | 'L']> = [
      [entVers[0].id, entVers[1].id, 'W'],
      [entVers[0].id, entVers[1].id, 'W'],
      [entVers[0].id, entVers[2].id, 'W'],
      [entVers[0].id, entVers[2].id, 'W'],
      [entVers[1].id, entVers[2].id, 'W'],
      [entVers[1].id, entVers[2].id, 'L'],
    ];
    rrGames.forEach(([p1, p2, outcome], i) => {
      db.recordCompletedTournamentGame({
        id: `rr-${i + 1}`,
        tournamentId: 'sf-test',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: i + 1,
        outcome,
        p1: {versionId: p1, team: 'Pikachu|||static|||||||]'},
        p2: {versionId: p2, team: 'Pikachu|||static|||||||]'},
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome,
            turns: 10,
            endReason: 'normal',
            p1: {bankSeconds: 100},
            p2: {bankSeconds: 100},
          },
        ],
        completedAt: 1_780_001_000 + i,
      });
    });
    for (let i = 0; i < 10; i++) {
      db.recordCompletedTournamentGame({
        id: `sf-${i + 1}`,
        tournamentId: 'sf-test',
        stage: 'Superfinal',
        cycle: 1,
        matchupGame: i + 1,
        outcome: 'W',
        p1: {versionId: entVers[0].id, team: 'Pikachu|||static|||||||]'},
        p2: {versionId: entVers[1].id, team: 'Pikachu|||static|||||||]'},
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome: 'W',
            turns: 10,
            endReason: 'normal',
            p1: {bankSeconds: 100},
            p2: {bankSeconds: 100},
          },
        ],
        completedAt: 1_780_002_000 + i,
      });
    }
    db.setTournamentStatus('sf-test', 'completed', 1_780_003_000);
  });

  afterEach(() => {
    db.close();
  });

  test('excludes Superfinal games from Stage 1 Round Robin tiebreak Elo', () => {
    const finalEntrants = db.getTournamentEntrants('sf-test');
    expect(finalEntrants.map(e => [e.agentSlug, e.finalRank])).toEqual([
      ['entrant-a', 1],
      ['entrant-b', 2],
      ['entrant-c', 3],
    ]);
  });

  test('clears finalRank when a completed tournament is reopened to running', () => {
    db.setTournamentStatus('sf-test', 'running', 1_780_003_100);
    expect(db.getTournamentEntrants('sf-test').every(e => e.finalRank === undefined)).toBe(true);
  });

  test('getTournamentBestOf infers N for Best-of-N rules or formats', () => {
    expect(database.getTournamentBestOf('gen9ou', undefined)).toBe(1);
    expect(database.getTournamentBestOf('gen1ou', ['Sleep Clause Mod'])).toBe(1);
    expect(
      database.getTournamentBestOf('gen9championsvgc2026regmc', ['Open Team Sheets', 'Best of = 3'])
    ).toBe(3);
    expect(database.getTournamentBestOf('gen9championsvgc2026regmc', '["Best-of-3"]')).toBe(3);
    expect(database.getTournamentBestOf('gen9vgc2026regibo3', undefined)).toBe(3);
    expect(database.getTournamentBestOf('gen9vgc2026regibo5', ['Best of = 5'])).toBe(5);
  });

  test('persists Best-of-N per-game telemetry in tournament_games linked to matches', () => {
    db.upsertTournament({
      id: 'bo3-tour',
      name: 'VGC Bo3 Tour',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      rulesJson: JSON.stringify(['Open Team Sheets', 'Best of = 3']),
      startsAt: 1_785_000_000,
      status: 'running',
      gamesPerMatchup: 4,
      parallelTables: 2,
      hardware: 'L4',
    });
    expect(db.getTournament('bo3-tour')?.bestOf).toBe(3);

    const entVers = db.getTournamentEntrants('sf-test');
    for (const e of entVers) {
      db.upsertTournamentEntrant({
        tournamentId: 'bo3-tour',
        agentId: e.agentId,
        versionId: e.versionId,
        seed: e.seed,
      });
    }
    const recorded = db.recordCompletedTournamentGame({
      id: 'bo3-m1',
      tournamentId: 'bo3-tour',
      stage: 'Round Robin',
      cycle: 1,
      matchupGame: 1,
      outcome: 'W',
      p1: {versionId: entVers[0].versionId, team: 'Pikachu|||static|||||||]'},
      p2: {versionId: entVers[1].versionId, team: 'Pikachu|||static|||||||]'},
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 8,
          endReason: 'normal',
          p1: {
            bankSeconds: 135,
            initMillis: 950,
            teamPreviewMillis: 420,
            meanTurnMillis: 290,
            peakRam: 1200,
          },
          p2: {
            bankSeconds: 120,
            initMillis: 600,
            teamPreviewMillis: 310,
            meanTurnMillis: 400,
            peakRam: 1400,
          },
        },
        {
          gameNumber: 2,
          seed: '5,6,7,8',
          outcome: 'L',
          turns: 10,
          endReason: 'normal',
          p1: {bankSeconds: 118, meanTurnMillis: 320, peakRam: 1220},
          p2: {bankSeconds: 130, meanTurnMillis: 410, peakRam: 1450},
        },
        {
          gameNumber: 3,
          seed: '9,10,11,12',
          outcome: 'W',
          turns: 9,
          endReason: 'timeout',
          p1: {bankSeconds: 112, meanTurnMillis: 320, peakRam: 1240},
          p2: {bankSeconds: 0, meanTurnMillis: 450, peakRam: 1480},
        },
      ],
      completedAt: 1_785_000_500,
    });
    expect(recorded.duplicate).toBe(false);
    expect(recorded.game.games).toHaveLength(3);
    expect(recorded.game.games[1].seed).toBe('5,6,7,8');
    expect(recorded.game.games[2].seed).toBe('9,10,11,12');
    expect(recorded.game.games.map(g => g.outcome)).toEqual(['W', 'L', 'W']);
    expect(recorded.game.games.map(g => g.turns)).toEqual([8, 10, 9]);
    expect(recorded.game.games[2].endReason).toBe('timeout');
    expect(recorded.game.games[2].p1.bankSeconds).toBe(112);
    expect(recorded.game.games[2].p2.bankSeconds).toBe(0);
    expect(recorded.game.games[0].p1.initMillis).toBe(950);
    expect(recorded.game.games[0].p1.teamPreviewMillis).toBe(420);
    expect(recorded.game.games[0].p2.initMillis).toBe(600);
    expect(recorded.game.games[0].p2.teamPreviewMillis).toBe(310);
    expect(recorded.game.games[2].p1.meanTurnMillis).toBe(320);
    expect(recorded.game.games[2].p2.peakRam).toBe(1480);
  });

  const createTelemetryDb = () => {
    const telDb = new database.Database(':memory:', {now: 1_760_000_000});
    telDb.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    telDb.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    telDb.syncProjectsFromYaml(`
- slug: alpha
  name: Alpha
  arena:
    developers:
      - github: alpha-dev
- slug: beta
  name: Beta
  arena:
    developers:
      - github: beta-dev
`, undefined, 1_760_000_000);
    telDb.setAgentLadders('alpha', database.ALL_SLOTS, 1_760_000_000);
    telDb.setAgentLadders('beta', database.ALL_SLOTS, 1_760_000_000);
    const alpha = telDb.getAgentBySlug('alpha')!;
    const beta = telDb.getAgentBySlug('beta')!;
    const vA = telDb.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/a.tar.gz',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen9ou20261109', 'gen1ou20261109'],
      now: 1_760_000_010,
    });
    const vB = telDb.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/b.tar.gz',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen9ou20261109', 'gen1ou20261109'],
      now: 1_760_000_010,
    });
    telDb.applySubmissionStatus({
      versionId: vA.id,
      smokeStatus: 'passed',
      smokeDurationMillis: 1500,
      smokeInitMillis: 700,
      smokeTeamPreviewMillis: 250,
      smokeTurnMillis: 90,
      smokePeakRam: 100,
      now: 1_760_000_020,
    });
    telDb.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: 1_760_000_020});
    return {telDb, alpha, vA, vB};
  };

  test('persists smoke timing telemetry on passed agent versions', () => {
    const {telDb, vA} = createTelemetryDb();
    try {
      const vAPassed = telDb.getVersionById(vA.id)!;
      expect(vAPassed.smokeInitMillis).toBe(700);
      expect(vAPassed.smokeTeamPreviewMillis).toBe(250);
      expect(vAPassed.smokeTurnMillis).toBe(90);
    } finally {
      telDb.close();
    }
  });

  test('averages per-ladder init, team preview, turn, mean RAM telemetry across matches', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'sv-m1',
          ladderId: 'gen9ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'normal',
              p1: {
                peakRam: 200, bankSeconds: 140, initMillis: 1000,
                teamPreviewMillis: 300, meanTurnMillis: 100,
              },
              p2: {
                peakRam: 100, bankSeconds: 140, initMillis: 500,
                teamPreviewMillis: 100, meanTurnMillis: 50,
              },
            },
            {
              outcome: 'W',
              turns: 12,
              endReason: 'normal',
              p1: {
                peakRam: 400, bankSeconds: 140, initMillis: 2000,
                teamPreviewMillis: 500, meanTurnMillis: 200,
              },
              p2: {
                peakRam: 100, bankSeconds: 140, initMillis: 500,
                teamPreviewMillis: 100, meanTurnMillis: 50,
              },
            },
          ],
          completedAt: 1_760_000_100,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          id: 'sv-m2',
          ladderId: 'gen9ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '5,6,7,8',
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'normal',
              p1: {
                peakRam: 600, bankSeconds: 140, initMillis: 2500,
                teamPreviewMillis: 600, meanTurnMillis: 250,
              },
              p2: {
                peakRam: 100, bankSeconds: 140, initMillis: 500,
                teamPreviewMillis: 100, meanTurnMillis: 50,
              },
            },
            {
              outcome: 'L',
              turns: 12,
              endReason: 'normal',
              p1: {
                peakRam: 600, bankSeconds: 140, initMillis: 2500,
                teamPreviewMillis: 600, meanTurnMillis: 250,
              },
              p2: {
                peakRam: 100, bankSeconds: 140, initMillis: 500,
                teamPreviewMillis: 100, meanTurnMillis: 50,
              },
            },
          ],
          completedAt: 1_760_000_200,
        },
      });

      const svEntry = telDb.getAgentLadderProfileEntries(alpha.id, 'gen9ou20261109')[0];
      expect(svEntry.meanInitMillis).toBe(2000);
      expect(svEntry.meanTeamPreviewMillis).toBe(500);
      expect(svEntry.meanTurnMillis).toBe(200);
      expect(svEntry.meanRam).toBe(450);
      expect(svEntry.peakRam).toBe(600);
    } finally {
      telDb.close();
    }
  });

  test('leaves meanTeamPreviewMillis undefined on ladders without team preview', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'rby-m1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '9,10,11,12',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 15,
              endReason: 'normal',
              p1: {peakRam: 120, bankSeconds: 140, initMillis: 800, meanTurnMillis: 80},
              p2: {peakRam: 100, bankSeconds: 140, initMillis: 400, meanTurnMillis: 40},
            },
            {
              outcome: 'W',
              turns: 15,
              endReason: 'normal',
              p1: {peakRam: 140, bankSeconds: 140, initMillis: 800, meanTurnMillis: 100},
              p2: {peakRam: 100, bankSeconds: 140, initMillis: 400, meanTurnMillis: 40},
            },
          ],
          completedAt: 1_760_000_300,
        },
      });

      const rbyEntry = telDb.getAgentLadderProfileEntries(alpha.id, 'gen1ou20261109')[0];
      expect(rbyEntry.meanInitMillis).toBe(800);
      expect(rbyEntry.meanTeamPreviewMillis).toBeUndefined();
      expect(rbyEntry.meanTurnMillis).toBe(90);
      expect(rbyEntry.meanRam).toBe(130);
      expect(rbyEntry.peakRam).toBe(140);
    } finally {
      telDb.close();
    }
  });

  test('getRecentMatchesForAgentOnLadder deduplicates self-play across versions', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const vA2 = telDb.createSubmission({
        agentId: alpha.id,
        version: '2.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-v2.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_000 + 15 * 86_400,
      });
      telDb.applySubmissionStatus({
        versionId: vA2.id,
        smokeStatus: 'passed',
        now: 1_760_000_010 + 15 * 86_400,
      });
      const base = {
        ladderId: 'gen1ou20261109',
        seed: '1,2,3,4',
        category: 'WL' as const,
        games: [
          {
            outcome: 'W' as const,
            turns: 12,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
          },
          {
            outcome: 'L' as const,
            turns: 14,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
          },
        ],
      };
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-1', p1VersionId: vA.id, p2VersionId: vB.id, completedAt: 100},
      });
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-2', p1VersionId: vA.id, p2VersionId: vA2.id, completedAt: 200},
      });
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-3', p1VersionId: vB.id, p2VersionId: vA2.id, completedAt: 300},
      });

      const recent = telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', 10);
      expect(recent.map(m => m.id)).toEqual(['m-3', 'm-2', 'm-1']);
    } finally {
      telDb.close();
    }
  });

  test('getRecentMatchesForAgentOnLadder returns empty array for non-positive limits', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'm-limit-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '1,2,3,4',
          category: 'WL',
          games: [
            {
              outcome: 'W',
              turns: 12,
              endReason: 'normal',
              p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            },
            {
              outcome: 'L',
              turns: 14,
              endReason: 'normal',
              p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
              p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            },
          ],
          completedAt: 100,
        },
      });
      expect(telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', 0)).toEqual([]);
      expect(telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', -1)).toEqual([]);
    } finally {
      telDb.close();
    }
  });

  test('getMatchesPage filters ladder matches per agent with MULTI-INDEX OR predicate', () => {
    const {telDb, vA, vB} = createTelemetryDb();
    try {
      telDb.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen3ou20261109'").run();
      const base = {
        seed: '1,2,3,4',
        category: 'WL' as const,
        games: [
          {
            outcome: 'W' as const,
            turns: 12,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
          },
          {
            outcome: 'L' as const,
            turns: 14,
            endReason: 'normal',
            p1: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
            p2: {peakRam: 100, bankSeconds: 140, initMillis: 500, meanTurnMillis: 50},
          },
        ],
      };
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'rby-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          completedAt: 100,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'rby-2',
          ladderId: 'gen1ou20261109',
          p1VersionId: vB.id,
          p2VersionId: vA.id,
          completedAt: 200,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'adv-1',
          ladderId: 'gen3ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          completedAt: 300,
        },
      });

      const byAgent = telDb.getMatchesPage({
        ladderId: 'gen1ou20261109',
        agentSlug: 'alpha',
      });
      expect(byAgent.total).toBe(2);
      expect(byAgent.matches.map(m => m.id)).toEqual(['rby-2', 'rby-1']);

      const byPair = telDb.getMatchesPage({
        ladderId: 'gen1ou20261109',
        agentSlug: 'alpha',
        opponentSlug: 'beta',
      });
      expect(byPair.total).toBe(2);
      expect(byPair.matches.map(m => m.id)).toEqual(['rby-2', 'rby-1']);

      const plan = telDb.db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) AS count
        FROM matches m
        WHERE ((m.ladder_id = ? AND m.p1_version_id IN (?))
          OR (m.ladder_id = ? AND m.p2_version_id IN (?)))
      `).all('gen1ou20261109', vA.id, 'gen1ou20261109', vA.id) as Array<{detail: string}>;
      expect(plan.map(p => p.detail).join('\n')).toContain('MULTI-INDEX OR');
    } finally {
      telDb.close();
    }
  });

  test('getRatingSnapshotsForLadder filters by agentId in chronological order per version', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const ins = telDb.db.prepare(`
        INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const t10 = Math.floor(Date.UTC(2026, 10, 10, 0) / 1000);
      const t11 = Math.floor(Date.UTC(2026, 10, 11, 4) / 1000);
      const t12 = Math.floor(Date.UTC(2026, 10, 12, 8) / 1000);
      ins.run('gen1ou20261109', vA.id, t12, 12, 1620, 40, 62);
      ins.run('gen1ou20261109', vA.id, t10, 4, 1550, 60, 55);
      ins.run('gen1ou20261109', vB.id, t11, 8, 1480, 50, 48);

      const alphaSnaps = telDb.getRatingSnapshotsForLadder('gen1ou20261109', alpha.id);
      expect(alphaSnaps.map(s => `${s.versionId}:${s.bucketAt}`)).toEqual([
        `${vA.id}:${t10}`,
        `${vA.id}:${t12}`,
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getRatingSnapshotsForLadder filters by multiple agent IDs', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const beta = telDb.getAgentBySlug('beta')!;
      const ins = telDb.db.prepare(`
        INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const t10 = Math.floor(Date.UTC(2026, 10, 10, 0) / 1000);
      const t11 = Math.floor(Date.UTC(2026, 10, 11, 4) / 1000);
      ins.run('gen1ou20261109', vA.id, t10, 4, 1550, 60, 55);
      ins.run('gen1ou20261109', vB.id, t11, 8, 1480, 50, 48);

      const filtered = telDb.getRatingSnapshotsForLadder('gen1ou20261109', [alpha.id, beta.id]);
      expect(filtered.map(s => `${s.agentId}:${s.bucketAt}`)).toEqual([
        `${alpha.id}:${t10}`,
        `${beta.id}:${t11}`,
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getPairAggregatesForAgentOnLadder returns only pairs involving that agent', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.syncProjectsFromYaml(`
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
`, undefined, 1_760_000_000);
      telDb.setAgentLadders('gamma', database.ALL_SLOTS, 1_760_000_000);
      const gamma = telDb.getAgentBySlug('gamma')!;
      const vG = telDb.createSubmission({
        agentId: gamma.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/gamma.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_010,
      });
      telDb.applySubmissionStatus({versionId: vG.id, smokeStatus: 'passed', now: 1_760_000_020});
      const insPair = telDb.db.prepare(`
        INSERT INTO pair_aggregates (
          ladder_id, low_version_id, high_version_id, ww, wt, split, tl, ll
        )
        VALUES ('gen1ou20261109', ?, ?, 2, 0, 1, 0, 0)
      `);
      insPair.run(Math.min(vA.id, vB.id), Math.max(vA.id, vB.id));
      insPair.run(Math.min(vB.id, vG.id), Math.max(vB.id, vG.id));

      const alphaPairs = telDb.getPairAggregatesForAgentOnLadder('gen1ou20261109', alpha.id);
      expect(alphaPairs).toHaveLength(1);
      expect([alphaPairs[0].lowVersionId, alphaPairs[0].highVersionId]).toEqual([
        Math.min(vA.id, vB.id),
        Math.max(vA.id, vB.id),
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getLadderHubSummaries computes entrant count, match count, plus #1 winner', () => {
    const {telDb, vA, vB} = createTelemetryDb();
    try {
      telDb.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      telDb.db.prepare(`
        UPDATE ladder_entries
        SET matches = 50, ww = 34, ll = 16, elo = 1640, se = 28,
            gxe = 68.4, rank_current = 1
        WHERE ladder_id = 'gen1ou20261109' AND version_id = ?
      `).run(vA.id);
      telDb.db.prepare(`
        UPDATE ladder_entries
        SET matches = 50, ww = 16, ll = 34, elo = 1360, se = 28,
            gxe = 31.6, rank_current = 2
        WHERE ladder_id = 'gen1ou20261109' AND version_id = ?
      `).run(vB.id);

      const summary = telDb.getLadderHubSummaries().get('gen1ou20261109');
      expect(summary).toEqual({
        entrantCount: 2,
        matchCount: 50,
        hasActiveEntries: true,
        top1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          elo: 1640,
          ci95: 55,
          gxe: 68.4,
          wins: 34,
          losses: 16,
          ties: 0,
        },
      });
    } finally {
      telDb.close();
    }
  });

  test('getLatestAgentLadderArtifact returns the newest passed ladder submission artifact', () => {
    const {telDb, alpha} = createTelemetryDb();
    try {
      telDb.refundCooldown('alpha', 1_760_000_050);
      const v2 = telDb.createSubmission({
        agentId: alpha.id,
        version: '2.0.0',
        package: 'oci',
        url: 'https://github.com/pkmn/alpha-2.0.0.tar',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen3ou20261109'],
        now: 1_760_000_100,
      });
      telDb.applySubmissionStatus({
        versionId: v2.id,
        smokeStatus: 'passed',
        unpackedBytes: 128 * 1024 * 1024,
        now: 1_760_000_110,
      });
      expect(telDb.getLatestAgentLadderArtifact(alpha.id)).toEqual({
        package: 'oci',
        unpackedBytes: 128 * 1024 * 1024,
      });
    } finally {
      telDb.close();
    }
  });

  test('getTournamentGames paginates completed games with offset', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const beta = telDb.getAgentBySlug('beta')!;
      telDb.upsertTournament({
        id: '9',
        name: 'Tournament #9',
        format: 'gen1ou',
        version: '0.11.0',
        gamesPerMatchup: 6,
        parallelTables: 1,
        hardware: 'Mac mini M4',
        status: 'running',
        startsAt: 1_760_000_000,
      });
      telDb.upsertTournamentEntrant({
        tournamentId: '9',
        agentId: alpha.id,
        versionId: vA.id,
        seed: 1,
      });
      telDb.upsertTournamentEntrant({
        tournamentId: '9',
        agentId: beta.id,
        versionId: vB.id,
        seed: 2,
      });
      for (let i = 1; i <= 5; i++) {
        telDb.upsertTournamentGame({
          id: `t9-g${i}`,
          tournamentId: '9',
          stage: 'Round Robin',
          cycle: i,
          matchupGame: i,
          status: 'completed',
          outcome: 'W',
          p1: {versionId: vA.id},
          p2: {versionId: vB.id},
          games: [{gameNumber: 1, seed: `1,2,3,${i}`, outcome: 'W', turns: 12}],
          completedAt: 1_760_000_000 + i * 10,
        });
      }
      telDb.upsertTournamentGame({
        id: 't9-pending',
        tournamentId: '9',
        stage: 'Round Robin',
        cycle: 6,
        matchupGame: 6,
        status: 'pending',
        p1: {versionId: vA.id},
        p2: {versionId: vB.id},
      });

      expect(telDb.countTournamentGames('9')).toBe(5);
      expect(telDb.getTournamentGames('9', 2, 0).map(g => g.id)).toEqual(['t9-g5', 't9-g4']);
      expect(telDb.getTournamentGames('9', 2, 2).map(g => g.id)).toEqual(['t9-g3', 't9-g2']);
      expect(telDb.getTournamentGames('9', 2, 4).map(g => g.id)).toEqual(['t9-g1']);
      expect(telDb.getTournamentGames('9', 0, 0)).toEqual([]);
    } finally {
      telDb.close();
    }
  });

  test('tournament entry queries expose smokeInfoStatus preferring tournament diagnostics', () => {
    const infoDb = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      infoDb.syncLadders(undefined, now);
      infoDb.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      b: b.2\n',
        undefined,
        now
      );
      const alpha = infoDb.getAgentBySlug('alpha')!;
      const beta = infoDb.getAgentBySlug('beta')!;
      infoDb.upsertTournament({
        id: 't-info',
        name: 'Tournament #11',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: now + 7 * 86_400,
        status: 'scheduled',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });

      const vAlpha = infoDb.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-info'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vAlpha.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-info',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'full',
        }, {
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'none',
        }],
        now: now + 10,
      });

      const vBeta = infoDb.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0.0',
        sha256: 'b'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-info'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vBeta.id,
        smokeStatus: 'passed',
        diagnostics: [{
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'partial',
        }],
        now: now + 10,
      });

      const byAgent = infoDb.getTournamentEntrantsByAgent();
      expect(byAgent.get(alpha.id)?.[0].smokeInfoStatus).toBe('full');
      expect(byAgent.get(beta.id)?.[0].smokeInfoStatus).toBe('partial');

      expect(infoDb.getTournamentEntriesForAgent(alpha.id)[0].smokeInfoStatus).toBe('full');
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBe('partial');

      infoDb.db.prepare('DELETE FROM smoke_diagnostics WHERE version_id = ?').run(vBeta.id);
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBeUndefined();
      expect('smokeInfoStatus' in infoDb.getTournamentEntriesForAgent(beta.id)[0]).toBe(false);
    } finally {
      infoDb.close();
    }
  });

  test('tournament entry queries aggregate minimum info_status across multiple diagnostics', () => {
    const infoDb = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      infoDb.syncLadders(undefined, now);
      infoDb.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      b: b.2\n',
        undefined,
        now
      );
      const alpha = infoDb.getAgentBySlug('alpha')!;
      const beta = infoDb.getAgentBySlug('beta')!;
      infoDb.upsertTournament({
        id: 't-agg',
        name: 'Tournament #12',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: now + 7 * 86_400,
        status: 'scheduled',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });

      const vAlpha = infoDb.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-agg'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vAlpha.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'full',
        }, {
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'partial',
        }],
        now: now + 10,
      });

      const vBeta = infoDb.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0.0',
        sha256: 'b'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-agg'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vBeta.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'partial',
        }, {
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'none',
        }],
        now: now + 10,
      });

      expect(infoDb.getTournamentEntrantsByAgent().get(alpha.id)?.[0].smokeInfoStatus).toBe(
        'partial'
      );
      expect(infoDb.getTournamentEntrantsByAgent().get(beta.id)?.[0].smokeInfoStatus).toBe('none');
      expect(infoDb.getTournamentEntriesForAgent(alpha.id)[0].smokeInfoStatus).toBe('partial');
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBe('none');
    } finally {
      infoDb.close();
    }
  });
});

describe('ranked gate and Top-K reign invariants', () => {
  function createRankedField(count: number, now = 1_760_000_000) {
    const db = new database.Database(':memory:');
    db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: upcoming
  discord: '999000111'
`, now);
    const yamlLines: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = `Agent${String(i + 1).padStart(2, '0')}`;
      yamlLines.push(
        `- name: ${name}`,
        '  active: 2026',
        '  arena:',
        '    owners:',
        `      dev${i + 1}: dev${i + 1}.${i + 1}`
      );
    }
    db.syncProjectsFromYaml(yamlLines.join('\n'), undefined, now);
    const versionIds: number[] = [];
    for (let i = 0; i < count; i++) {
      const slug = `agent${String(i + 1).padStart(2, '0')}`;
      db.setAgentLadders(slug, database.ALL_SLOTS, now);
      const ag = db.getAgentBySlug(slug)!;
      const dev = db.db.prepare('SELECT id FROM developers WHERE agent_id = ?').get(ag.id) as {
        id: number;
      };
      db.db.prepare('UPDATE developers SET discord_id = ? WHERE id = ?')
        .run(`100000000${i + 1}`, dev.id);
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: (i + 1).toString(16).padStart(2, '0').repeat(32),
        ladderIds: ['gen9randombattle'],
        now: now + 10 + i,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: now + 20 + i});
      versionIds.push(sub.id);
    }
    db.setLadderAnchor('gen9randombattle', 'agent01', '1.0.0', now + 50);
    db.setLadderStatus('gen9randombattle', 'active', now + 60);
    return {db, versionIds, now};
  }

  function recordPair(
    db: database.Database,
    id: string,
    p1: number,
    p2: number,
    cat: 'WW' | 'WL' | 'LL',
    completedAt: number
  ) {
    db.recordCompletedMatch({
      match: {
        id,
        ladderId: 'gen9randombattle',
        p1VersionId: p1,
        p2VersionId: p2,
        seed: '1,2,3,4',
        category: cat,
        games: [
          {
            outcome: cat === 'LL' ? 'L' : 'W',
            turns: 12,
            endReason: 'normal',
            p1: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
            p2: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
          },
          {
            outcome: cat === 'WW' ? 'W' : 'L',
            turns: 12,
            endReason: 'normal',
            p1: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
            p2: {peakRam: 128, bankSeconds: 120, meanTurnMillis: 100},
          },
        ],
        completedAt,
      },
    });
  }

  test('withholds official rank below 20 matches', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let k = 0; k < 19; k++) {
        recordPair(db, `m-${seq++}`, versionIds[0], versionIds[1], 'WL', now + 100 + seq * 60);
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.every(e => e.rankCurrent === undefined)).toBe(true);
    } finally {
      db.close();
    }
  });

  function playUntilRanked(
    db: database.Database,
    versionIds: readonly number[],
    now: number
  ) {
    let seq = 1;
    let rankedAtStep: number | undefined;
    for (let k = 0; k < 80; k++) {
      const cat = k % 3 === 0 ? 'LL' : 'WW';
      const ts = now + 100 + seq * 120;
      recordPair(db, `np-${seq++}`, versionIds[0], versionIds[1], cat, ts);
      const cur = db.getLeaderboardEntries('gen9randombattle');
      if (cur.every(e => e.rankCurrent !== undefined)) {
        if (rankedAtStep === undefined) {
          rankedAtStep = seq;
        } else {
          break;
        }
      }
    }
    const entries = db.getLeaderboardEntries('gen9randombattle');
    return {
      leader: entries.find(e => e.rankCurrent === 1)!,
      runnerUp: entries.find(e => e.rankCurrent === 2)!,
    };
  }

  test('withholds official rank above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries[0].matches).toBe(20);
      expect(entries[0].se).toBeGreaterThan(database.RANKED_MAX_SE);
      expect(entries.every(e => e.rankCurrent === undefined)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('withholds peaks above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const raw = db.db.prepare(
        'SELECT best_rank, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[0]) as {
        best_rank: number | null;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(raw.best_rank).toBeNull();
      expect(raw.max_elo).toBeNull();
      expect(raw.max_gxe).toBeNull();
    } finally {
      db.close();
    }
  });

  test('withholds Top-1 reign above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const raw = db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_total_seconds: number;
      };
      expect(raw.top1_entered_at).toBeNull();
      expect(raw.top1_total_seconds).toBe(0);
    } finally {
      db.close();
    }
  });

  test('withholds Discord #1 crown above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      expect(db.getArenaLadderRoleTargets()[0].discordIds).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('accrues peaks once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader, runnerUp} = playUntilRanked(db, versionIds, now);
      expect(leader).toBeDefined();
      expect(runnerUp).toBeDefined();
      expect(leader.rankedAt).toBeDefined();
      expect(leader.se).toBeLessThanOrEqual(database.RANKED_MAX_SE);

      const entryRaw = db.db.prepare(
        'SELECT best_rank, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        best_rank: number | null;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(entryRaw.best_rank).toBe(1);
      expect(entryRaw.max_elo).not.toBeNull();
      expect(entryRaw.max_gxe).not.toBeNull();

      const fam = db.getAgentLadderStats('gen9randombattle', leader.agentId)!;
      expect(fam.bestRank).toBe(1);
      expect(fam.maxElo).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('accrues Top-1 reign once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now);
      expect(leader.rankedAt).toBeDefined();
      const entryRaw = db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        top1_entered_at: number | null;
        top1_total_seconds: number;
      };
      expect(entryRaw.top1_entered_at).not.toBeNull();
      expect(entryRaw.top1_total_seconds).toBeGreaterThan(0);

      const fam = db.getAgentLadderStats('gen9randombattle', leader.agentId)!;
      expect(fam.top1EnteredAt).toBeDefined();
      expect(fam.top1TotalSeconds).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('awards Discord #1 crown once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now);
      expect(leader.rankedAt).toBeDefined();
      const targets = db.getArenaLadderRoleTargets();
      expect(targets[0].agentId).toBe(leader.agentId);
      expect(targets[0].discordIds).toEqual(['1000000001']);
    } finally {
      db.close();
    }
  });

  test('blocks new ladder submissions while active version is provisional', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `prov-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const provEntries = db.getLeaderboardEntries('gen9randombattle');
      const nonAnchor = provEntries.find(e => !e.isAnchor)!;
      expect(nonAnchor.rankedAt).toBeUndefined();
      const blockedElig = db.evaluateLadderEligibility(nonAnchor.agentId, now + 20 * 86_400);
      const blockedSlot = blockedElig.ladders.find(l => l.ladderId === 'gen9randombattle')!;
      expect(blockedSlot.canSubmit).toBe(false);
      expect(blockedSlot.provisionalVersion).toBe('1.0.0');
    } finally {
      db.close();
    }
  });

  test('unblocks new ladder submissions once active version reaches SE <= 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now + 200_000);
      expect(leader.rankedAt).toBeDefined();
      const openElig = db.evaluateLadderEligibility(leader.agentId, now + 20 * 86_400);
      const openSlot = openElig.ladders.find(l => l.ladderId === 'gen9randombattle')!;
      expect(openSlot.canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('orders leaderboard entries by MAP Elo with provisional entries inline', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1644, se = 29, ranked_at = ?, rank_current = 1 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[0]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1637, se = 22, ranked_at = ?, rank_current = 2 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[1]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1750, se = 60, ranked_at = NULL, rank_current = NULL ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(versionIds[2]);

      const rows = db.getLeaderboardEntries('gen9randombattle');
      expect(rows.map(r => r.versionId)).toEqual([versionIds[2], versionIds[0], versionIds[1]]);
      expect(rows[0].rankCurrent).toBeUndefined();
      expect(rows[1].rankCurrent).toBe(1);
      expect(rows[2].rankCurrent).toBe(2);
    } finally {
      db.close();
    }
  });

  test('latches ranked_at so ranked entries stay non-provisional if SE rises above 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1644, se = 31.5, ranked_at = ?, rank_current = 1 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[0]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1750, se = 60, ranked_at = NULL, rank_current = NULL ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(versionIds[1]);

      const rows = db.getLeaderboardEntries('gen9randombattle');
      expect(rows.map(r => r.versionId)).toEqual([versionIds[1], versionIds[0]]);
      expect(database.isEntryRanked(rows[0])).toBe(false);
      expect(database.isEntryRanked(rows[1])).toBe(true);
    } finally {
      db.close();
    }
  });

  test('freezes peak stats after retirement when later matches shift posterior Elo', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      // Play 20 mirror pairs between agent02 (v1) and agent03 (v2) so v1 stays provisional.
      for (let k = 0; k < 20; k++) {
        recordPair(db, `ret-${seq++}`, versionIds[1], versionIds[2], 'WW', now + 100 + seq * 60);
      }
      const before = db.db.prepare(
        'SELECT se, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[1]) as {
        se: number;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(before.se).toBeGreaterThan(database.RANKED_MAX_SE);
      expect(before.max_elo).toBeNull();
      expect(before.max_gxe).toBeNull();

      // Retire agent02 while still provisional.
      db.retireLadderEntry('gen9randombattle', 'agent02', '1.0.0', now + 50_000);

      // agent03 plays heavily against anchor agent01, shifting posterior Elo/SE across the graph.
      for (let k = 0; k < 40; k++) {
        recordPair(
          db, `ret-${seq++}`, versionIds[2], versionIds[0], k % 4 === 0 ? 'WL' : 'WW',
          now + 60_000 + seq * 60
        );
      }

      const after = db.db.prepare(
        'SELECT se, max_elo, max_elo_at, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[1]) as {
        se: number;
        max_elo: number | null;
        max_elo_at: number | null;
        max_gxe: number | null;
      };
      expect(after.max_elo).toBeNull();
      expect(after.max_elo_at).toBeNull();
      expect(after.max_gxe).toBeNull();
    } finally {
      db.close();
    }
  });

  test('withholds Top-1 reign when only one project is ranked', () => {
    const field = createRankedField(7);
    try {
      let seq = 1;
      for (let s = 1; s < 7; s++) {
        for (let k = 0; k < 15; k++) {
          recordPair(
            field.db,
            `hub-${seq++}`,
            field.versionIds[0],
            field.versionIds[s],
            k % 3 === 0 ? 'WW' : k % 3 === 1 ? 'LL' : 'WL',
            field.now + 100 + seq * 120
          );
        }
      }
      const entries = field.db.getLeaderboardEntries('gen9randombattle');
      const hub = entries.find(e => e.versionId === field.versionIds[0])!;
      expect(hub.rankedAt).toBeDefined();
      expect(hub.rankCurrent).toBe(1);
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(1);
      const raw = field.db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(hub.versionId) as {top1_entered_at: number | null; top1_total_seconds: number};
      expect(raw.top1_entered_at).toBeNull();
      expect(raw.top1_total_seconds).toBe(0);
    } finally {
      field.db.close();
    }
  });

  test('withholds Discord #1 role when only one project is ranked', () => {
    const field = createRankedField(7);
    try {
      let seq = 1;
      for (let s = 1; s < 7; s++) {
        for (let k = 0; k < 15; k++) {
          recordPair(
            field.db,
            `hub-d-${seq++}`,
            field.versionIds[0],
            field.versionIds[s],
            k % 3 === 0 ? 'WW' : k % 3 === 1 ? 'LL' : 'WL',
            field.now + 100 + seq * 120
          );
        }
      }
      const discordTargets = field.db.getArenaLadderRoleTargets();
      expect(discordTargets[0].discordIds).toEqual([]);
    } finally {
      field.db.close();
    }
  });

  test('withholds Top-10 reign when 10 or fewer projects are ranked', () => {
    const {db, versionIds, now} = createRankedField(10);
    try {
      let seq = 1;
      for (let round = 0; round < 12; round++) {
        for (let i = 0; i < 10; i++) {
          for (let j = i + 1; j < 10; j++) {
            const cat = i === 0
              ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
              : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
            recordPair(db, `t10-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 60);
          }
        }
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(10);
      const leader = entries.find(e => e.versionId === versionIds[0])!;
      expect(leader.rankedAt).toBeDefined();
      const raw = db.db.prepare(
        'SELECT top1_total_seconds, top10_entered_at, top10_total_seconds ' +
        'FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        top1_total_seconds: number;
        top10_entered_at: number | null;
        top10_total_seconds: number;
      };
      expect(raw.top1_total_seconds).toBeGreaterThan(0);
      expect(raw.top10_entered_at).toBeNull();
      expect(raw.top10_total_seconds).toBe(0);
    } finally {
      db.close();
    }
  });

  test('accrues Top-10 reign for ranked leaders once 11 projects are ranked', () => {
    const {db, versionIds, now} = createRankedField(11);
    try {
      let seq = 1;
      for (let round = 0; round < 10; round++) {
        for (let i = 0; i < 11; i++) {
          for (let j = i + 1; j < 11; j++) {
            const cat = j === 10
              ? (round % 5 === 0 ? 'LL' : round % 4 === 0 ? 'WL' : 'WW')
              : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
            recordPair(db, `t11-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 60);
          }
        }
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(11);
      const leader = entries.find(e => e.versionId === versionIds[0])!;
      expect(leader.rankedAt).toBeDefined();
      expect(leader.rankMax).toBeLessThanOrEqual(10);
      const raw = db.db.prepare(
        'SELECT top10_entered_at, top10_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {top10_entered_at: number | null; top10_total_seconds: number};
      expect(raw.top10_entered_at).not.toBeNull();
      expect(raw.top10_total_seconds).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings clears stale ranks, peaks, or Top-K clocks on small ladders', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let k = 0; k < 12; k++) {
        recordPair(
          db, `stale-${seq++}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 5 * 3600
        );
      }
      // Simulate pre-migration stale ranks and Top-10/Top-100 clocks from old rules.
      db.db.prepare(`
        UPDATE ladder_entries
        SET rank_current = 1, rank_min = 1, rank_max = 1,
            top10_entered_at = ?, top10_max_streak_seconds = 7200, top10_total_seconds = 7200,
            top100_entered_at = ?, top100_max_streak_seconds = 7200, top100_total_seconds = 7200
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).run(now + 100, now + 100, versionIds[0]);
      db.db.prepare(`
        UPDATE agent_ladder_stats
        SET top10_entered_at = ?, top10_max_streak_seconds = 7200, top10_total_seconds = 7200,
            top100_entered_at = ?, top100_max_streak_seconds = 7200, top100_total_seconds = 7200
        WHERE ladder_id = 'gen9randombattle'
      `).run(now + 100, now + 100);

      const res = db.replayLadderRatings('gen9randombattle');
      expect(res.matchesReplayed).toBe(12);
      expect(res.snapshotsWritten).toBeGreaterThan(2);

      const entry = db.db.prepare(`
        SELECT rank_current, top10_entered_at, top10_total_seconds,
               top100_entered_at, top100_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as Record<string, unknown>;
      expect(entry).toEqual({
        rank_current: null,
        top10_entered_at: null,
        top10_total_seconds: 0,
        top100_entered_at: null,
        top100_total_seconds: 0,
      });

      const fam = db.db.prepare(`
        SELECT top10_entered_at, top10_total_seconds,
               top100_entered_at, top100_total_seconds
        FROM agent_ladder_stats
        WHERE ladder_id = 'gen9randombattle'
        LIMIT 1
      `).get() as Record<string, unknown>;
      expect(fam).toEqual({
        top10_entered_at: null,
        top10_total_seconds: 0,
        top100_entered_at: null,
        top100_total_seconds: 0,
      });
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings matches live ratings, Top-1 clocks, or 4-hourly snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let round = 0; round < 35; round++) {
        for (const [i, j] of [[0, 1], [0, 2], [1, 2]] as const) {
          const cat = i === 0
            ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
            : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
          recordPair(
            db, `live-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 1800
          );
        }
      }
      const beforeEntries = db.db.prepare(`
        SELECT version_id, role, elo, se, gxe, rank_current, rank_min, rank_max,
               best_rank, max_elo, ranked_at, top1_entered_at, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY version_id ASC
      `).all();
      const beforeSnaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      const beforeMatches = db.db.prepare(`
        SELECT id, p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after
        FROM matches
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY completed_at ASC, id ASC
      `).all() as Array<{
        id: string;
        p1_elo_before: number;
        p1_elo_after: number;
        p2_elo_before: number;
        p2_elo_after: number;
      }>;
      expect(beforeMatches.length).toBeGreaterThan(0);
      expect(beforeMatches[0].p1_elo_before).toBe(1500);
      expect(beforeMatches[0].p2_elo_before).toBe(1500);
      // Clear persisted Elo columns to verify replay backfills historical NULL rows identically.
      db.db.prepare(`
        UPDATE matches
        SET p1_elo_before = NULL, p1_elo_after = NULL, p2_elo_before = NULL, p2_elo_after = NULL
        WHERE ladder_id = 'gen9randombattle'
      `).run();

      db.replayLadderRatings('gen9randombattle');

      const afterEntries = db.db.prepare(`
        SELECT version_id, role, elo, se, gxe, rank_current, rank_min, rank_max,
               best_rank, max_elo, ranked_at, top1_entered_at, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY version_id ASC
      `).all() as Array<Record<string, unknown>>;
      const afterSnaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(afterEntries).toHaveLength(beforeEntries.length);
      for (let i = 0; i < beforeEntries.length; i++) {
        const b = beforeEntries[i] as Record<string, unknown>;
        const a = afterEntries[i];
        expect(a.version_id).toBe(b.version_id);
        expect(a.role).toBe(b.role);
        expect(a.rank_current).toBe(b.rank_current);
        expect(a.rank_min).toBe(b.rank_min);
        expect(a.rank_max).toBe(b.rank_max);
        expect(a.best_rank).toBe(b.best_rank);
        expect(a.ranked_at).toBe(b.ranked_at);
        expect(a.top1_entered_at).toBe(b.top1_entered_at);
        expect(a.top1_total_seconds).toBe(b.top1_total_seconds);
        expect(a.elo as number).toBeCloseTo(b.elo as number, 8);
        expect(a.se as number).toBeCloseTo(b.se as number, 8);
        expect(a.gxe as number).toBeCloseTo(b.gxe as number, 8);
      }
      expect(afterSnaps).toHaveLength(beforeSnaps.length);
      for (let i = 0; i < beforeSnaps.length; i++) {
        expect(afterSnaps[i].versionId).toBe(beforeSnaps[i].versionId);
        expect(afterSnaps[i].bucketAt).toBe(beforeSnaps[i].bucketAt);
        expect(afterSnaps[i].matches).toBe(beforeSnaps[i].matches);
        expect(afterSnaps[i].rankCurrent).toBe(beforeSnaps[i].rankCurrent);
        expect(afterSnaps[i].elo).toBeCloseTo(beforeSnaps[i].elo, 8);
        expect(afterSnaps[i].se).toBeCloseTo(beforeSnaps[i].se, 8);
      }
      const afterMatches = db.db.prepare(`
        SELECT id, p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after
        FROM matches
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY completed_at ASC, id ASC
      `).all() as typeof beforeMatches;
      expect(afterMatches).toHaveLength(beforeMatches.length);
      for (let i = 0; i < beforeMatches.length; i++) {
        expect(afterMatches[i].id).toBe(beforeMatches[i].id);
        expect(afterMatches[i].p1_elo_before).toBeCloseTo(beforeMatches[i].p1_elo_before, 8);
        expect(afterMatches[i].p1_elo_after).toBeCloseTo(beforeMatches[i].p1_elo_after, 8);
        expect(afterMatches[i].p2_elo_before).toBeCloseTo(beforeMatches[i].p2_elo_before, 8);
        expect(afterMatches[i].p2_elo_after).toBeCloseTo(beforeMatches[i].p2_elo_after, 8);
      }
    } finally {
      db.close();
    }
  });

  test('pkmn replay-ratings replays active ladders via CLI', async () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      recordPair(db, 'cli-1', versionIds[0], versionIds[1], 'WW', now + 100);
      recordPair(db, 'cli-2', versionIds[0], versionIds[1], 'WL', now + 6 * 3600);
      const logs: string[] = [];
      await runPkmnCli(['replay-ratings'], {db, now: now + 7 * 3600, log: line => logs.push(line)});
      expect(logs).toEqual([
        'Replayed gen9randombattle: 2 matches, 4 snapshot rows',
      ]);
      db.setLadderStatus('gen9randombattle', 'archived', now + 8 * 3600);
      await expect(
        runPkmnCli(['replay-ratings', 'gen9randombattle'], {db, now: now + 9 * 3600})
      ).rejects.toThrow(/Cannot replay ratings on archived ladder/);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves mid-bucket retired and quarantined career snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const bucketBase = database.snapshotBucketAt(now + 1000) + database.SNAPSHOT_BUCKET_SECONDS;
      // Match 1 in bucket B: v0 vs v1 (all 3 active; v1 plays in bucket B)
      recordPair(db, 'ret-1', versionIds[0], versionIds[1], 'WW', bucketBase + 60);
      // v1 retires mid-bucket B before Match 2 closes bucket B
      db.retireLadderEntry('gen9randombattle', 'agent02', '1.0.0', bucketBase + 120);
      // Match 2 in the SAME bucket B: v0 vs v2
      recordPair(db, 'ret-2', versionIds[0], versionIds[2], 'WL', bucketBase + 180);
      // Match 3 in bucket B+1: v0 vs v2, then v2 is quarantined after playing
      recordPair(
        db,
        'ret-3',
        versionIds[0],
        versionIds[2],
        'WW',
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS + 60
      );
      db.quarantineVersion(
        'agent03',
        '1.0.0',
        'crash',
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS + 120
      );

      db.replayLadderRatings('gen9randombattle');

      const snaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      // v1 retained its bucket B snapshot even though it retired before bucket B closed.
      expect(
        snaps.some(s => s.versionId === versionIds[1] && s.bucketAt === bucketBase)
      ).toBe(true);
      // v2 retained snapshots in rating_snapshots for both buckets during its active career
      // before quarantine (so unquarantining later restores its full historical chart).
      const v2Snaps = db.db.prepare(
        'SELECT bucket_at FROM rating_snapshots ' +
        'WHERE ladder_id = ? AND version_id = ? ORDER BY bucket_at'
      ).all('gen9randombattle', versionIds[2]) as Array<{bucket_at: number}>;
      expect(v2Snaps.map(r => r.bucket_at)).toEqual([
        bucketBase,
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS,
      ]);
      // Final roles are still retired / quarantined after replay.
      const roles = db.db.prepare(
        'SELECT version_id, role FROM ladder_entries WHERE ladder_id = ? ORDER BY version_id'
      ).all('gen9randombattle') as Array<{version_id: number; role: string}>;
      expect(roles.find(r => r.version_id === versionIds[1])?.role).toBe('retired');
      expect(roles.find(r => r.version_id === versionIds[2])?.role).toBe('quarantined');
    } finally {
      db.close();
    }
  });

  test('recomputeLadderRatings omits 0-match entries from rating_snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      recordPair(db, 'zero-snap-1', versionIds[0], versionIds[1], 'WW', now + 200);
      const snaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(snaps.map(s => s.versionId).sort((a, b) => a - b)).toEqual(
        [versionIds[0], versionIds[1]].sort((a, b) => a - b)
      );
      expect(snaps.some(s => s.versionId === versionIds[2])).toBe(false);
    } finally {
      db.close();
    }
  });

  test('admin recompute with prevMatchSec undefined does not inflate multi-reign maxStreak', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let ts = now + 1000;
      for (let round = 0; round < 35; round++) {
        for (const [i, j] of [[0, 1], [0, 2], [1, 2]] as const) {
          const cat = i === 0
            ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
            : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
          ts += 600;
          recordPair(db, `reign-${round}-${i}-${j}`, versionIds[i], versionIds[j], cat, ts);
        }
      }
      const lastMatchAt = ts;

      // Seed a completed first reign (50,000s) plus an active 600s second reign at lastMatchAt.
      db.db.prepare(`
        UPDATE ladder_entries
        SET top1_entered_at = ?, top1_max_streak_seconds = 50000, top1_total_seconds = 50600
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).run(lastMatchAt - 600, versionIds[0]);

      // Admin recompute 55,000s later with prevMatchSec = undefined.
      db.recomputeLadderRatings('gen9randombattle', lastMatchAt + 55_000);

      const row = db.db.prepare(`
        SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_max_streak_seconds: number;
        top1_total_seconds: number;
      };
      expect(row.top1_max_streak_seconds).toBe(50000);
      expect(row.top1_total_seconds).toBe(50600);
      // Zero-credit admin recompute must not shift entered_at forward before the next match.
      expect(row.top1_entered_at).toBe(lastMatchAt - 600);

      // A subsequent match 55,600s later credits the full wall-clock interval without shifting
      // entered_at (600 + 55,600 = 56,200s active run).
      recordPair(db, 'reign-post-gap', versionIds[0], versionIds[1], 'WW', lastMatchAt + 55_600);
      const after = db.db.prepare(`
        SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_max_streak_seconds: number;
        top1_total_seconds: number;
      };
      expect(after.top1_max_streak_seconds).toBe(56_200);
      expect(after.top1_total_seconds).toBe(106_200);
      expect(after.top1_entered_at).toBe(lastMatchAt - 600);
    } finally {
      db.close();
    }
  });

  test('credits full wall-clock Top-1 reign across multi-hour gaps on replay', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let ts = now + 1000;
      for (let round = 0; round < 35; round++) {
        for (const [i, j] of [[0, 1], [0, 2], [1, 2]] as const) {
          const cat = i === 0
            ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
            : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
          ts += 600;
          recordPair(db, `gap-seed-${round}-${i}-${j}`, versionIds[i], versionIds[j], cat, ts);
        }
      }
      const queryClocks = () =>
        db.db.prepare(`
          SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
          FROM ladder_entries
          WHERE ladder_id = 'gen9randombattle' AND version_id = ?
        `).get(versionIds[0]) as {
          top1_entered_at: number | null;
          top1_max_streak_seconds: number;
          top1_total_seconds: number;
        };
      const before = queryClocks();
      expect(before.top1_entered_at).not.toBeNull();

      // Next match lands 18,000s (5h) later; full wall-clock duration is credited cleanly.
      recordPair(db, 'gap-after-5h', versionIds[0], versionIds[1], 'WW', ts + 18_000);
      const liveClocks = queryClocks();
      expect(liveClocks.top1_entered_at).toBe(before.top1_entered_at);
      expect(liveClocks.top1_total_seconds).toBe(before.top1_total_seconds + 18_000);
      expect(liveClocks.top1_max_streak_seconds).toBe(before.top1_max_streak_seconds + 18_000);

      db.replayLadderRatings('gen9randombattle');
      expect(queryClocks()).toEqual(liveClocks);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings is idempotent, handles 0-match ladders, and isolates seasons', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      // 0-match replay leaves prior ratings and writes 0 snapshots.
      const zeroRes = db.replayLadderRatings('gen9randombattle');
      expect(zeroRes.matchesReplayed).toBe(0);
      expect(zeroRes.snapshotsWritten).toBe(0);

      recordPair(db, 'idem-1', versionIds[0], versionIds[1], 'WW', now + 1000);
      recordPair(db, 'idem-2', versionIds[0], versionIds[1], 'WL', now + 20_000);

      const first = db.replayLadderRatings('gen9randombattle');
      const snapAfterFirst = db.getRatingSnapshotsForLadder('gen9randombattle');
      const second = db.replayLadderRatings('gen9randombattle');
      const snapAfterSecond = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(second).toEqual(first);
      expect(snapAfterSecond).toEqual(snapAfterFirst);

      // Replaying another ladder leaves gen9randombattle snapshots untouched.
      db.syncLaddersFromYaml(
        '- id: gen9randombattle\n  name: RAND\n  format: gen9randombattle\n  team: random\n' +
        '- id: gen1ou20261109\n  name: RBY\n  format: gen1ou\n  team: harvested\n',
        now + 25_000
      );
      db.replayLadderRatings('gen1ou20261109');
      expect(db.getRatingSnapshotsForLadder('gen9randombattle')).toEqual(snapAfterFirst);
    } finally {
      db.close();
    }
  });

  test('per-ladder eligibility isolates rotated seasons and summarizes multi-ladder blocks', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      const now = 1_760_000_000;
      db.syncLaddersFromYaml(
        '- id: gen1ou20261109\n  name: RBY\n  format: gen1ou\n  team: random\n' +
        '- id: gen3ou20261109\n  name: ADV\n  format: gen3ou\n  team: random\n' +
        '- id: gen9ou20261109\n  name: SV\n  format: gen9ou\n  team: random\n',
        now
      );
      db.syncProjectsFromYaml(
        '- name: MultiAgent\n  active: 2026\n  arena:\n    owners:\n      mdev: mdev.1\n' +
        '- name: Rival\n  active: 2026\n  arena:\n    owners:\n      rdev: rdev.2\n',
        undefined,
        now
      );
      db.setAgentLadders('multiagent', ['rby', 'adv', 'sv'], now);
      db.setAgentLadders('rival', ['rby', 'adv', 'sv'], now);
      const mb = db.getAgentBySlug('multiagent')!;
      const rv = db.getAgentBySlug('rival')!;

      // Activate v1 on RBY + ADV simultaneously -> same-version multi-ladder cooldown summary.
      const v1 = db.createSubmission({
        agentId: mb.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/mb1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 10});

      const multiCd = db.evaluateLadderEligibility(mb.id, now + 86400);
      expect(multiCd.summary.canSubmit).toBe(true);
      expect(multiCd.summary.reason).toContain('14-day cooldown active on RBY, ADV');

      // Rotate RBY to a new season: cooldown on outgoing RBY does not block the new season.
      const r1 = db.createSubmission({
        agentId: rv.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/rv1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 15,
      });
      db.applySubmissionStatus({versionId: r1.id, smokeStatus: 'passed', now: now + 20});
      db.setLadderAnchor('gen1ou20261109', 'multiagent', '1.0', now + 25);
      db.setLadderStatus('gen1ou20261109', 'active', now + 30);
      db.rotateLadder({
        oldLadderId: 'gen1ou20261109',
        archivedName: 'RBY S1',
        next: {id: 'gen1ou20261201', name: 'RBY', format: 'gen1ou', team: 'random'},
        now: now + 100,
      });
      const afterRotate = db.evaluateLadderEligibility(mb.id, now + 200);
      const newRby = afterRotate.ladders.find(l => l.ladderId === 'gen1ou20261201');
      expect(newRby?.canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('survey_responses upsert preserves created_at on update', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      const first = db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover',
        responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['blitz']}}),
        notes: 'Initial note',
        now: 1100,
      });
      expect(first.createdAt).toBe(1100);
      expect(first.updatedAt).toBe(1100);

      const second = db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover_renamed',
        responsesJson: JSON.stringify({
          rby: {level: 'entered', mods: ['blitz', 'limited']},
          gsc: {level: 'interested', mods: []},
        }),
        notes: 'Updated note',
        now: 1500,
      });
      expect(second.createdAt).toBe(1100);
      expect(second.updatedAt).toBe(1500);
      expect(second.discordUsername).toBe('open_cover_renamed');
      expect(second.notes).toBe('Updated note');
    } finally {
      db.close();
    }
  });

  test('getAllSurveyResponses joins linked project metadata via discord_id', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      db.syncProjectsFromYaml(
        '- name: Magpie\n  active: 2026\n  arena:\n    owners:\n      open-cover: oc.10001\n',
        undefined,
        1000
      );
      db.linkDeveloperDiscord('open-cover', '111222333', 'open_cover');

      db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover',
        responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['blitz']}}),
        notes: 'Linked',
        now: 1500,
      });
      db.upsertSurveyResponse({
        discordId: '999888777',
        discordUsername: 'unlinked_member',
        responsesJson: JSON.stringify({bss: {level: 'support', mods: []}}),
        notes: '',
        now: 1200,
      });

      const all = db.getAllSurveyResponses();
      expect(all).toHaveLength(2);
      expect(all[0]).toMatchObject({
        discordId: '111222333',
        discordUsername: 'open_cover',
        agentSlug: 'magpie',
        agentName: 'Magpie',
      });
      expect(all[1]).toMatchObject({
        discordId: '999888777',
        discordUsername: 'unlinked_member',
        agentId: undefined,
        agentSlug: undefined,
        agentName: undefined,
      });
    } finally {
      db.close();
    }
  });

  test('getLadderMatchSequenceSummary returns zeros on an empty matches table', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      expect(db.getLadderMatchSequenceSummary()).toEqual({
        globalMatchCount: 0,
        lastMatchByLadder: {},
      });
    } finally {
      db.close();
    }
  });

  test('getLadderMatchSequenceSummary breaks equal completed_at ties by match id', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: random
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: random
  status: active
`, 1000);
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    qualified: true
    owners:
      dev1: dev1.1
- name: Beta
  active: 2026
  arena:
    qualified: true
    owners:
      dev2: dev2.2
`, undefined, 1000);
      const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
      const adv = db.getCurrentLadders().find(l => l.slot === 'adv')!;
      db.setAgentLadders('alpha', ['rby', 'adv'], 1000);
      db.setAgentLadders('beta', ['rby', 'adv'], 1000);
      const a1 = db.getAgentBySlug('alpha')!;
      const a2 = db.getAgentBySlug('beta')!;
      const d1 = db.getDevelopersForAgent(a1.id)[0];
      const d2 = db.getDevelopersForAgent(a2.id)[0];
      const v1 = db.createSubmission({
        agentId: a1.id, developerId: d1.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id, adv.id], now: 1000,
      });
      const v2 = db.createSubmission({
        agentId: a2.id, developerId: d2.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: [rby.id, adv.id], now: 1000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1001});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1001});

      const record = (id: string, ladderId: string, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            category: 'WW',
            games: [
              {
                outcome: 'W',
                turns: 10,
                endReason: 'normal',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'W',
                turns: 10,
                endReason: 'normal',
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt,
          },
        });
      };
      // Ordered globally by (completed_at ASC, id ASC):
      // seq 1: (2000, 'm-a') on rby, seq 2: (2000, 'm-b') on adv, seq 3: (2001, 'm-c') on rby.
      record('m-a', rby.id, 2000);
      record('m-b', adv.id, 2000);
      record('m-c', rby.id, 2001);

      expect(db.getLadderMatchSequenceSummary([rby.id, adv.id])).toEqual({
        globalMatchCount: 3,
        lastMatchByLadder: {[rby.id]: 3, [adv.id]: 2},
      });
      expect(db.getLadderMatchSequenceSummary([adv.id])).toEqual({
        globalMatchCount: 3,
        lastMatchByLadder: {[adv.id]: 2},
      });
    } finally {
      db.close();
    }
  });

  test('getMatchMetrics returns an empty array for an empty ladderIds list', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLaddersFromYaml(
        '- name: RBY\n  format: gen1ou\n  id: rby-test\n  team: harvested\n  status: active\n',
        100
      );
      const rby = db.getLadder('rby-test')!;
      db.syncProjectsFromYaml(
        '- name: Alpha\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  arena:\n    owners:\n      b: b.2\n',
        os.tmpdir(),
        100
      );
      const a1 = db.getAgentBySlug('alpha')!;
      const a2 = db.getAgentBySlug('beta')!;
      db.setAgentLadders(a1.id, ['rby']);
      db.setAgentLadders(a2.id, ['rby']);
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [rby.id],
        now: 200,
      });
      const v2 = db.createSubmission({
        agentId: a2.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [rby.id],
        now: 200,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 300});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 300});
      db.recordCompletedMatch({
        match: {
          id: 'm-empty-filter',
          ladderId: rby.id,
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              outcome: 'W',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
            },
            {
              outcome: 'W',
              turns: 10,
              endReason: 'win',
              p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
            },
          ],
          completedAt: 2000,
        },
      });
      expect(db.getMatchMetrics({ladderIds: []})).toEqual([]);
      expect(db.getMatchMetrics({ladderIds: [rby.id]})).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats scales per-ladder calendar seconds by wall duration', () => {
    const t0 = 1_760_000_000;
    const now = t0 + 100 + 7 * 86400;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      const adv = db.getActiveLadderBySlot('adv')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, adv.id);
      const empty = db.getArenaThroughputStats([rby.id, adv.id], now);
      expect(empty.totalMatchesPerDay).toBe(0);
      expect(empty.secondsPerMatchByLadder.size).toBe(0);

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby', 'adv'], t0);
      db.setAgentLadders('beta', ['rby', 'adv'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id, adv.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id, adv.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      const rec = (id: string, ladderId: string, gameMillis: number, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId, p1VersionId: v1.id, p2VersionId: v2.id, seed: '1,2,3,4',
            category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win', durationMillis: gameMillis,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win', durationMillis: gameMillis,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            completedAt,
          },
        });
      };
      // 10 slow RBY matches (200s each) and 10 fast ADV matches (50s each) over 7 days.
      for (let i = 0; i < 10; i++) {
        rec(`rby-${i}`, rby.id, 100_000, t0 + 100 + i * 3600);
        rec(`adv-${i}`, adv.id, 25_000, t0 + 200 + i * 3600);
      }
      const tp = db.getArenaThroughputStats([rby.id, adv.id], now);
      expect(tp.totalMatchesPerDay).toBeCloseTo(20 / 7, 5);
      const rbySec = tp.secondsPerMatchByLadder.get(rby.id)!;
      const advSec = tp.secondsPerMatchByLadder.get(adv.id)!;
      expect(rbySec).toBeGreaterThan(advSec * 2);
      // Total simulated calendar time for the observed mix equals the 7-day window.
      expect(10 * rbySec + 10 * advSec).toBeCloseTo(7 * 86400, -1);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats avoids inflating duty factor during sub-24h cold start', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      // Six continuous 600s matches over ~1 hour (5s overhead between matches).
      for (let i = 0; i < 6; i++) {
        const start = t0 + 100 + i * 605;
        db.recordCompletedMatch({
          match: {
            id: `cold-${i}`, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id,
            seed: '1,2,3,4', category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win', durationMillis: 300_000,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win', durationMillis: 300_000,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            startedAt: start, completedAt: start + 600,
          },
        });
      }
      const now = t0 + 100 + 5 * 605 + 600;
      const tp = db.getArenaThroughputStats([rby.id], now);
      const rbySeconds = tp.secondsPerMatchByLadder.get(rby.id)!;
      // Elapsed span is 3625s vs 3600s wall time (~1.007x duty), never inflated to a 24h window.
      expect(rbySeconds).toBeGreaterThanOrEqual(600);
      expect(rbySeconds).toBeLessThan(615);
      expect(tp.totalMatchesPerDay).toBeGreaterThan(140);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats caps elapsed span at 7 days when older matches exist', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      const rec = (id: string, start: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id,
            seed: '1,2,3,4', category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win', durationMillis: 300_000,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win', durationMillis: 300_000,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            startedAt: start, completedAt: start + 600,
          },
        });
      };
      // One historical match 10 days ago, plus 7 recent matches in the last hour.
      const now = t0 + 10 * 86400;
      rec('old-0', t0 + 100);
      for (let i = 0; i < 7; i++) rec(`recent-${i}`, now - 5000 + i * 605);

      const tp = db.getArenaThroughputStats([rby.id], now);
      // 7 matches over the full 7-day span = 1 match/day (not inflated by the 1-hour recent burst).
      expect(tp.totalMatchesPerDay).toBeCloseTo(1, 6);
      expect(tp.fallbackSecondsPerMatch).toBeCloseTo(86400, 3);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats distinguishes slow from fast versions on the same ladder', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {ga: ga.3}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      db.setAgentLadders('gamma', ['rby'], t0);
      const mk = (agentId: number, ch: string) => {
        const v = db.createSubmission({
          agentId, version: '1.0', package: 'bundle',
          url: `https://example.com/${ch}.tar.gz`, sha256: ch.repeat(64),
          ladderIds: [rby.id], now: t0,
        });
        db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: t0 + 10});
        return v;
      };
      const vSlow = mk(alpha.id, 'a');
      const vMed = mk(beta.id, 'b');
      const vFast = mk(gamma.id, 'c');

      const rec = (id: string, p1: number, p2: number, wallSeconds: number, at: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: p1, p2VersionId: p2, seed: '1,2,3,4',
            category: 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'win', durationMillis: wallSeconds * 500,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
              {
                outcome: 'L', turns: 10, endReason: 'win', durationMillis: wallSeconds * 500,
                p1: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
                p2: {peakRam: 128, bankSeconds: 100, meanTurnMillis: 10},
              },
            ],
            startedAt: at - wallSeconds, completedAt: at,
          },
        });
      };
      // Alpha vs Beta takes 1200s; Gamma vs Beta takes 300s.
      for (let i = 0; i < 6; i++) {
        rec(`slow-${i}`, vSlow.id, vMed.id, 1200, t0 + 2000 + i * 2000);
        rec(`fast-${i}`, vFast.id, vMed.id, 300, t0 + 3000 + i * 2000);
      }
      const tp = db.getArenaThroughputStats([rby.id], t0 + 15000);
      const byVersion = tp.secondsPerMatchByVersion.get(rby.id)!;
      const slowSeconds = byVersion.get(vSlow.id)!;
      const fastSeconds = byVersion.get(vFast.id)!;
      const ladderSeconds = tp.secondsPerMatchByLadder.get(rby.id)!;
      expect(slowSeconds).toBeGreaterThan(ladderSeconds * 1.25);
      expect(fastSeconds).toBeLessThan(ladderSeconds * 0.75);
    } finally {
      db.close();
    }
  });

  test('getTournamentTeamOutcomes returns only completed rows with non-null teams', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n',
        undefined,
        t0
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.upsertTournament({
        id: 't-teams',
        name: 'Team Usage Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'L4',
        startsAt: t0 + 86400,
        status: 'scheduled',
      });
      const vA = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'oci',
        url: 'ghcr.io/pkmn/a:1.0', sha256: 'a'.repeat(64),
        ladderIds: [], tournamentIds: ['t-teams'], now: t0,
      });
      const vB = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'oci',
        url: 'ghcr.io/pkmn/b:1.0', sha256: 'b'.repeat(64),
        ladderIds: [], tournamentIds: ['t-teams'], now: t0,
      });
      db.db.prepare("UPDATE tournaments SET status = 'running' WHERE id = 't-teams'").run();
      db.upsertTournamentGame({
        id: 'tm-done',
        tournamentId: 't-teams',
        cycle: 1,
        matchupGame: 1,
        p1: {versionId: vA.id, team: 'Great Tusk|||protosynthesis|knockoff|||||||'},
        p2: {versionId: vB.id, team: 'Dragapult|||infiltrator|dracometeor|||||||'},
        status: 'completed',
        outcome: 'W',
        completedAt: t0 + 100,
      });
      db.upsertTournamentGame({
        id: 'tm-pending',
        tournamentId: 't-teams',
        cycle: 1,
        matchupGame: 2,
        p1: {versionId: vB.id, team: 'Kingambit|||supremeoverlord|kowtowcleave|||||||'},
        p2: {versionId: vA.id},
        status: 'pending',
      });
      db.upsertTournamentGame({
        id: 'tm-empty',
        tournamentId: 't-teams',
        cycle: 2,
        matchupGame: 1,
        p1: {versionId: vA.id},
        p2: {versionId: vB.id},
        status: 'completed',
        outcome: 'L',
        completedAt: t0 + 200,
      });

      const rows = db.getTournamentTeamOutcomes('t-teams');
      expect(rows).toHaveLength(1);
      expect(rows[0].p1Team).toContain('Great Tusk');
      expect(rows[0].p2Team).toContain('Dragapult');
    } finally {
      db.close();
    }
  });

  test('getTournamentEntriesForAgent aggregates Superfinal records across both slots', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {carol: carol.3}}\n',
        undefined,
        t0
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.upsertTournament({
        id: 't-sf',
        name: 'Superfinal Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'L4',
        startsAt: t0 + 86400,
        status: 'scheduled',
      });
      const mkVer = (agentId: number, ch: string) => db.createSubmission({
        agentId, version: '1.0', package: 'oci',
        url: `ghcr.io/pkmn/${ch}:1.0`, sha256: ch.repeat(64),
        ladderIds: [], tournamentIds: ['t-sf'], now: t0,
      });
      const vA = mkVer(alpha.id, 'a');
      const vB = mkVer(beta.id, 'b');
      const vG = mkVer(gamma.id, 'c');
      db.db.prepare(
        "UPDATE tournaments SET status = 'completed', completed_at = ? WHERE id = 't-sf'"
      ).run(t0 + 1000);
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: alpha.id, versionId: vA.id, seed: 1, finalRank: 1,
      });
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: beta.id, versionId: vB.id, seed: 2, finalRank: 2,
      });
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: gamma.id, versionId: vG.id, seed: 3, finalRank: 3,
      });
      db.upsertTournamentGame({
        id: 'sf-1', tournamentId: 't-sf', stage: 'Superfinal', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vB.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 500,
      });
      db.upsertTournamentGame({
        id: 'sf-2', tournamentId: 't-sf', stage: 'Superfinal', cycle: 1, matchupGame: 2,
        p1: {versionId: vB.id}, p2: {versionId: vA.id},
        status: 'completed', outcome: 'L', completedAt: t0 + 600,
      });
      db.upsertTournamentGame({
        id: 'sf-3', tournamentId: 't-sf', stage: 'Superfinal', cycle: 2, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vB.id},
        status: 'completed', outcome: 'T', completedAt: t0 + 700,
      });
      db.upsertTournamentGame({
        id: 'sf-4', tournamentId: 't-sf', stage: 'Superfinal', cycle: 2, matchupGame: 2,
        p1: {versionId: vB.id}, p2: {versionId: vA.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 800,
      });
      db.upsertTournamentGame({
        id: 'rr-1', tournamentId: 't-sf', stage: 'Round Robin', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vG.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 100,
      });

      const aEntries = db.getTournamentEntriesForAgent(alpha.id);
      const bEntries = db.getTournamentEntriesForAgent(beta.id);
      const gEntries = db.getTournamentEntriesForAgent(gamma.id);
      expect(aEntries[0].superfinal).toEqual({wins: 2, ties: 1, losses: 1});
      expect(bEntries[0].superfinal).toEqual({wins: 1, ties: 1, losses: 2});
      expect(gEntries[0].superfinal).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('getMatchBoundsByLadder returns earliest/latest completed timestamps per ladder', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});
      for (const [id, ts] of [['m-b', t0 + 500], ['m-a', t0 + 100], ['m-c', t0 + 900]] as const) {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id, seed: '1,2,3,4',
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
      const bounds = db.getMatchBoundsByLadder();
      expect(bounds.get(rby.id)).toEqual({firstAt: t0 + 100, lastAt: t0 + 900});
      expect(db.getMatchBoundsForLadder(rby.id)).toEqual({firstAt: t0 + 100, lastAt: t0 + 900});
      expect(db.getMatchBoundsForLadder('missing')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  const createReplacementFixture = (t0 = 1_760_000_000) => {
    const db = new database.Database(':memory:', {now: t0});
    db.syncLadders(undefined, t0);
    db.syncProjectsFromYaml(
      '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
      '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
      undefined,
      t0
    );
    const rby = db.getActiveLadderBySlot('rby')!;
    const sv = db.getActiveLadderBySlot('sv')!;
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, sv.id);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    db.setAgentLadders('alpha', ['rby', 'sv'], t0);
    db.setAgentLadders('beta', ['rby'], t0);

    const v1 = db.createSubmission({
      agentId: alpha.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
      ladderIds: [rby.id, sv.id], now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
    db.db.prepare(
      'UPDATE ladder_entries SET elo = 1600, se = 20, ranked_at = ?, matches = 80 ' +
      'WHERE version_id = ?'
    ).run(t0 + 100, v1.id);

    const t2 = t0 + database.COOLDOWN_SECONDS + 100;
    const v2 = db.createSubmission({
      agentId: alpha.id, version: '2.0', package: 'bundle',
      url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
      ladderIds: [rby.id], now: t2,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t2 + 10});
    db.db.prepare(
      'UPDATE ladder_entries SET elo = 1625, se = 29, ranked_at = ?, matches = 40 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run(t2 + 100, rby.id, v2.id);

    const betaV1 = db.createSubmission({
      agentId: beta.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/b1.tar.zst', sha256: 'c'.repeat(64),
      ladderIds: [rby.id], now: t0,
    });
    db.applySubmissionStatus({versionId: betaV1.id, smokeStatus: 'passed', now: t0 + 10});

    return {db, t0, t2, rby, sv, alpha, beta, v1, v2, betaV1};
  };

  test('migration 0030-ladder-entry-events.sql is classified as additive', () => {
    const sql = fs.readFileSync(
      path.join(database.MIGRATION_DIR, '0030-ladder-entry-events.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');
  });

  test('migration 0030-ladder-entry-events.sql backfills existing entries', () => {
    const sql = fs.readFileSync(
      path.join(database.MIGRATION_DIR, '0030-ladder-entry-events.sql'),
      'utf8'
    );
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.retireLadderEntry(rby.id, alpha.slug, '1.0', t0 + 100);
      // Drop the table and re-run 0030 to verify backfill on a pre-0030 database.
      db.db.exec('DROP TABLE ladder_entry_events');
      db.db.exec(sql);
      const events = db.getLadderEntryEvents(rby.id);
      expect(events.map(e => ({versionId: e.versionId, event: e.event, at: e.at}))).toEqual([
        {versionId: v1.id, event: 'activated', at: t0 + 10},
        {versionId: v1.id, event: 'retired', at: t0 + 100},
      ]);
    } finally {
      db.close();
    }
  });

  test('getReplacementOptionsByLadder orders higher above lower by Elo', () => {
    const {db, rby, alpha, v1, v2} = createReplacementFixture();
    try {
      const rbyOpt = db.getReplacementOptionsByLadder(alpha.id, [rby.id]).get(rby.id)!;
      expect(rbyOpt.higher.versionId).toBe(v2.id);
      expect(rbyOpt.lower.versionId).toBe(v1.id);
      expect(rbyOpt.defaultRetireVersionId).toBe(v1.id);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects untargeted ladder in retireByLadder', () => {
    const {db, t2, rby, sv, alpha, v1} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      expect(() => db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[sv.id]: v1.id}, now: t3 + 20,
      })).toThrow(/untargeted ladder/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects foreign versionId in retireByLadder', () => {
    const {db, t2, rby, alpha, betaV1} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      expect(() => db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[rby.id]: betaV1.id}, now: t3 + 20,
      })).toThrow(/not an active non-anchor version/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion retires developer-chosen active version', () => {
    const {db, t2, rby, alpha, v1, v2} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      const res = db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[rby.id]: v2.id}, now: t3 + 20,
      });
      expect(res.retiredByLadder[rby.id]).toBe(v2.id);
      const activeIds = db.getActiveEntriesForAgent(alpha.id)
        .filter(e => e.ladderId === rby.id)
        .map(e => e.versionId)
        .sort((a, b) => a - b);
      expect(activeIds).toEqual([v1.id, v3.id].sort((a, b) => a - b));
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves exact Top-1 clocks across retire/restore', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const ladderId = 'gen9randombattle';
      const agent1 = db.getAgentBySlug('agent01')!;
      db.setLadderAnchor(ladderId, 'agent03', '1.0.0', now + 50);
      let ts = now + 100;
      let seq = 1;
      // Phase 1: Establish ranked ratings with v0 clearly #1, v1 #2, v2 #3.
      for (let round = 0; round < 35; round++) {
        for (const [i, j, cat] of [
          [versionIds[0], versionIds[1], round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW'],
          [versionIds[0], versionIds[2], round % 5 === 0 ? 'LL' : round % 3 === 0 ? 'WL' : 'WW'],
          [versionIds[1], versionIds[2], round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL'],
        ] as const) {
          ts += 1800;
          recordPair(db, `rr-p1-${seq++}`, i, j, cat, ts);
        }
      }

      // Admin-retire v0 (the #1 entry).
      const retireAt = ts + 600;
      db.retireLadderEntry(ladderId, agent1.slug, '1.0.0', retireAt);

      // Phase 2: Matches while v0 is retired (v1 holds #1 and accrues Top-1 clock).
      ts = retireAt;
      for (let round = 0; round < 10; round++) {
        ts += 1800;
        recordPair(db, `rr-p2-${seq++}`, versionIds[1], versionIds[2], 'WW', ts);
      }

      // Restore v0 via admin anchor assignment (v0 retakes #1 and resumes accruing Top-1 clock).
      const restoreAt = ts + 600;
      db.setLadderAnchor(ladderId, agent1.slug, '1.0.0', restoreAt);

      // Phase 3: More matches after restoration.
      ts = restoreAt;
      for (let round = 0; round < 10; round++) {
        ts += 1800;
        recordPair(db, `rr-p3-${seq++}`, versionIds[0], versionIds[1], 'WW', ts);
      }

      const selectEntries = () => db.db.prepare(`
        SELECT version_id, role, rank_current, top1_entered_at,
               top1_max_streak_seconds, top1_total_seconds, elo, se
        FROM ladder_entries
        WHERE ladder_id = ?
        ORDER BY version_id ASC
      `).all(ladderId) as Array<Record<string, unknown>>;
      const selectFamilies = () => db.db.prepare(`
        SELECT agent_id, top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM agent_ladder_stats
        WHERE ladder_id = ?
        ORDER BY agent_id ASC
      `).all(ladderId) as Array<Record<string, unknown>>;

      const liveEntries = selectEntries();
      const liveFamilies = selectFamilies();
      const liveSnaps = db.getRatingSnapshotsForLadder(ladderId);

      // Verify both v0 and v1 accrued positive Top-1 time across the retire/restore gap.
      const v0Live = liveEntries.find(r => r.version_id === versionIds[0])!;
      const v1Live = liveEntries.find(r => r.version_id === versionIds[1])!;
      expect(v0Live.top1_total_seconds as number).toBeGreaterThan(0);
      expect(v1Live.top1_total_seconds as number).toBeGreaterThan(0);

      db.replayLadderRatings(ladderId);

      const replayedEntries = selectEntries();
      const replayedFamilies = selectFamilies();
      const replayedSnaps = db.getRatingSnapshotsForLadder(ladderId);

      expect(replayedEntries).toHaveLength(liveEntries.length);
      for (let i = 0; i < liveEntries.length; i++) {
        expect(replayedEntries[i].version_id).toBe(liveEntries[i].version_id);
        expect(replayedEntries[i].role).toBe(liveEntries[i].role);
        expect(replayedEntries[i].rank_current).toBe(liveEntries[i].rank_current);
        expect(replayedEntries[i].top1_entered_at).toBe(liveEntries[i].top1_entered_at);
        expect(replayedEntries[i].top1_max_streak_seconds).toBe(
          liveEntries[i].top1_max_streak_seconds
        );
        expect(replayedEntries[i].top1_total_seconds).toBe(liveEntries[i].top1_total_seconds);
        expect(replayedEntries[i].elo as number).toBeCloseTo(liveEntries[i].elo as number, 8);
        expect(replayedEntries[i].se as number).toBeCloseTo(liveEntries[i].se as number, 8);
      }
      expect(replayedFamilies).toEqual(liveFamilies);
      expect(replayedSnaps).toHaveLength(liveSnaps.length);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves Top-1 clocks after agent suspension', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const ladderId = 'gen9randombattle';
      db.setLadderAnchor(ladderId, 'agent03', '1.0.0', now + 50);
      let ts = now + 100;
      let seq = 1;
      for (let round = 0; round < 35; round++) {
        for (const [i, j, cat] of [
          [versionIds[0], versionIds[1], round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW'],
          [versionIds[0], versionIds[2], round % 5 === 0 ? 'LL' : round % 3 === 0 ? 'WL' : 'WW'],
          [versionIds[1], versionIds[2], round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL'],
        ] as const) {
          ts += 1800;
          recordPair(db, `susp-p1-${seq++}`, i, j, cat, ts);
        }
      }

      // Suspend agent01 (currently #1) by omitting it from projects.yml.
      const suspendAt = ts + 600;
      db.syncProjectsFromYaml(
        '- name: Agent02\n  active: 2026\n  arena: {qualified: true, owners: {a2: a2.2}}\n' +
        '- name: Agent03\n  active: 2026\n  arena: {qualified: true, owners: {a3: a3.3}}\n',
        undefined,
        suspendAt
      );

      const eventsAfterSuspend = db.getLadderEntryEvents(ladderId)
        .filter(e => e.versionId === versionIds[0]);
      expect(eventsAfterSuspend.some(e => e.event === 'retired' && e.at === suspendAt)).toBe(true);

      ts = suspendAt;
      for (let round = 0; round < 8; round++) {
        ts += 1800;
        recordPair(db, `susp-p2-${seq++}`, versionIds[1], versionIds[2], 'WW', ts);
      }

      const selectTop1 = () => db.db.prepare(`
        SELECT version_id, role, top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = ?
        ORDER BY version_id ASC
      `).all(ladderId);
      const liveRows = selectTop1();

      db.replayLadderRatings(ladderId);
      expect(selectTop1()).toEqual(liveRows);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings does not rewind enteredAt on legacy post-match retirement', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const ladderId = 'gen9randombattle';
      db.setLadderAnchor(ladderId, 'agent03', '1.0.0', now + 50);
      let ts = now + 100;
      let seq = 1;
      for (let round = 0; round < 35; round++) {
        for (const [i, j, cat] of [
          [versionIds[0], versionIds[1], round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW'],
          [versionIds[0], versionIds[2], round % 5 === 0 ? 'LL' : round % 3 === 0 ? 'WL' : 'WW'],
          [versionIds[1], versionIds[2], round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL'],
        ] as const) {
          ts += 1800;
          recordPair(db, `legacy-ret-${seq++}`, i, j, cat, ts);
        }
      }

      // Simulate a legacy row retired after the last match without a ladder_entry_events record.
      db.db.prepare(
        `UPDATE ladder_entries SET role = 'retired', retired_at = ?
         WHERE ladder_id = ? AND version_id = ?`
      ).run(ts + 500, ladderId, versionIds[0]);

      const beforeReplay = db.replayLadderRatings(ladderId);
      expect(beforeReplay.matchesReplayed).toBeGreaterThan(0);

      const v1Row = db.db.prepare(
        `SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
         FROM ladder_entries WHERE ladder_id = ? AND version_id = ?`
      ).get(ladderId, versionIds[1]) as {
        top1_entered_at: number | null;
        top1_max_streak_seconds: number;
        top1_total_seconds: number;
      };
      expect(v1Row.top1_entered_at).toBe(ts);
      expect(v1Row.top1_max_streak_seconds).toBeLessThanOrEqual(v1Row.top1_total_seconds);
    } finally {
      db.close();
    }
  });

  test('archiving a ladder records retired lifecycle events for active entries', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const ladderId = 'gen9randombattle';
      const archiveAt = now + 1000;
      db.setLadderStatus(ladderId, 'archived', archiveAt);
      const retiredEvents = db.getLadderEntryEvents(ladderId)
        .filter(e => e.event === 'retired' && e.at === archiveAt)
        .map(e => e.versionId)
        .sort((a, b) => a - b);
      expect(retiredEvents).toEqual(versionIds.slice().sort((a, b) => a - b));
    } finally {
      db.close();
    }
  });

  test('getReplacementOptionsByLadder defaults to older versionId on exact ties', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});

      const t2 = t0 + database.COOLDOWN_SECONDS + 100;
      const v2 = db.createSubmission({
        agentId: alpha.id, version: '2.0', package: 'bundle',
        url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t2,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t2 + 10});

      const opt = db.getReplacementOptionsByLadder(alpha.id, [rby.id]).get(rby.id)!;
      expect(opt.defaultRetireVersionId).toBe(v1.id);
      expect(opt.lower.versionId).toBe(v1.id);
      expect(opt.higher.versionId).toBe(v2.id);

      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'c'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      const activated = db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, now: t3 + 20,
      });
      expect(activated.retiredByLadder[rby.id]).toBe(opt.defaultRetireVersionId);
    } finally {
      db.close();
    }
  });

  test('recomputeLadderRatings preserves frozen GXE on archived ladders', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {a: a.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {b: b.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {c: c.3}}\n',
        undefined,
        t0
      );
      const rand = db.getActiveLadderBySlot('rand')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rand.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.setAgentLadders('alpha', ['rand'], t0);
      db.setAgentLadders('beta', ['rand'], t0);
      db.setAgentLadders('gamma', ['rand'], t0);
      const enroll = (agentId: number, ch: string) => {
        const sub = db.createSubmission({
          agentId, version: '1.0.0', package: 'bundle',
          url: `https://example.com/${ch}.tar.zst`, sha256: ch.repeat(64),
          ladderIds: [rand.id], now: t0,
        });
        db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: t0 + 10});
        return sub.id;
      };
      const aId = enroll(alpha.id, 'a');
      const bId = enroll(beta.id, 'b');
      const gId = enroll(gamma.id, 'c');
      db.setLadderAnchor(rand.id, 'beta', '1.0.0', t0 + 20);
      const recordFrozenMatch = (
        id: string,
        p1VersionId: number,
        p2VersionId: number,
        g2: 'W' | 'L',
        completedAt: number
      ) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rand.id, p1VersionId, p2VersionId,
            seed: '1,2,3,4',
            category: g2 === 'W' ? 'WW' : 'WL',
            games: [
              {
                outcome: 'W', turns: 10, endReason: 'normal',
                p1: {peakRam: 400, bankSeconds: 120, meanTurnMillis: 50},
                p2: {peakRam: 400, bankSeconds: 120, meanTurnMillis: 60},
              },
              {
                outcome: g2, turns: 10, endReason: 'normal',
                p1: {peakRam: 400, bankSeconds: 120, meanTurnMillis: 50},
                p2: {peakRam: 400, bankSeconds: 120, meanTurnMillis: 60},
              },
            ],
            completedAt,
          },
        });
      };
      for (let k = 0; k < 10; k++) {
        recordFrozenMatch(`arch-gxe-ab-${k}`, aId, bId, k % 2 === 0 ? 'W' : 'L', t0 + 100 + k * 60);
        recordFrozenMatch(`arch-gxe-ag-${k}`, aId, gId, 'W', t0 + 130 + k * 60);
      }
      // Retire weak Gamma before archiving so pre-archive GXE reflects only Alpha + Beta.
      db.retireLadderEntry(rand.id, 'gamma', '1.0.0', t0 + 1000);
      const preArchiveGxe = db.getLeaderboardEntries(rand.id).find(e => e.versionId === aId)!.gxe;
      db.setLadderStatus(rand.id, 'settling', t0 + 1100);
      db.setLadderStatus(rand.id, 'archived', t0 + 1200);
      db.recomputeLadderRatings(rand.id, t0 + 1300);
      const postRecomputeGxe =
        db.getLeaderboardEntries(rand.id).find(e => e.versionId === aId)!.gxe;
      expect(postRecomputeGxe).toBeCloseTo(preArchiveGxe, 8);
    } finally {
      db.close();
    }
  });

  const createCappedTournamentFixture = () => {
    const db = new database.Database(':memory:');
    const now = 1_760_000_000;
    db.syncProjectsFromYaml([
      '- name: Alpha',
      '  arena:',
      '    owners:',
      '      alice: alice.1',
      '- name: Beta',
      '  arena:',
      '    owners:',
      '      bob: bob.2',
      '- name: Gamma',
      '  arena:',
      '    owners:',
      '      carol: carol.3',
      '- name: Delta',
      '  arena:',
      '    owners:',
      '      dave: dave.4',
    ].join('\n'), undefined, now);
    db.upsertTournament({
      id: 'cap1',
      name: 'Tournament #1: Capped VGC',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      rulesJson: JSON.stringify(['Open Team Sheets', 'Best-of-3']),
      gamesPerMatchup: 4,
      batchSize: 4,
      superfinalPoints: 20,
      maxEntrants: 2,
      parallelTables: 2,
      hardware: 'GCP L4',
      status: 'scheduled',
      startsAt: now + 86400 * 7,
    });
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const gamma = db.getAgentBySlug('gamma')!;
    const delta = db.getAgentBySlug('delta')!;
    const submitFor = (agentId: number, ch: string, ts: number) => db.createSubmission({
      agentId,
      version: '1.0',
      package: 'oci',
      url: `ghcr.io/pkmn/a${agentId}:1.0`,
      sha256: ch.repeat(64),
      ladderIds: [],
      tournamentIds: ['cap1'],
      now: ts,
    });
    return {db, now, alpha, beta, gamma, delta, submitFor};
  };

  test('persists tournament superfinalPoints alongside maxEntrants', () => {
    const {db} = createCappedTournamentFixture();
    try {
      const saved = db.getTournament('cap1')!;
      expect(saved.superfinalPoints).toBe(20);
      expect(saved.maxEntrants).toBe(2);
    } finally {
      db.close();
    }
  });

  test('blocks createSubmission once tournament reaches maxEntrants', () => {
    const {db, now, alpha, beta, delta, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});

      const deltaStatus = db.computeAgentTournamentStatuses(delta.id, now + 10)[0];
      expect(deltaStatus.canSubmit).toBe(false);
      expect(deltaStatus.entrantCount).toBe(2);
      expect(deltaStatus.maxEntrants).toBe(2);
      expect(deltaStatus.reason).toContain('full (2/2 entrants)');
      expect(() => submitFor(delta.id, 'd', now + 10)).toThrow(/full \(2\/2 entrants\)/);
    } finally {
      db.close();
    }
  });

  test('blocks activateStagedVersion once tournament reaches maxEntrants', () => {
    const {db, now, alpha, beta, gamma, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      const vC = submitFor(gamma.id, 'c', now + 2);
      db.applySubmissionStatus({versionId: vC.id, smokeStatus: 'staged', now: now + 5});
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});

      expect(() => db.activateStagedVersion({
        versionId: vC.id,
        agentId: gamma.id,
        now: now + 12,
      })).toThrow(/full \(2\/2 entrants\)/);
      expect(db.getTournamentEntrants('cap1')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('skips enrollment on direct smoke pass when tournament maxEntrants is full', () => {
    const {db, now, alpha, beta, gamma, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      const vC = submitFor(gamma.id, 'c', now + 2);
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});
      db.applySubmissionStatus({versionId: vC.id, smokeStatus: 'passed', now: now + 8});
      const entrants = db.getTournamentEntrants('cap1');
      expect(entrants.map(e => e.agentSlug)).toEqual(['alpha', 'beta']);
    } finally {
      db.close();
    }
  });

  test('seeds Bo3 tournament entrants from base continuous ladder Elo', () => {
    const db = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      db.syncProjectsFromYaml([
        '- name: Alpha',
        '  arena: {owners: {alice: alice.1}}',
        '- name: Beta',
        '  arena: {owners: {bob: bob.2}}',
      ].join('\n'), undefined, now);
      db.syncLaddersFromYaml([
        '- name: Reg M-D',
        '  id: gen9championsvgc2026regmd',
        '  format: gen9championsvgc2026regmd',
        '  version: 0.11.3',
        '  team: pools',
        '  teams: 20',
        '  status: active',
      ].join('\n'), now);
      db.upsertTournament({
        id: 'bo3seed',
        name: 'Tournament #1: VGC 2026 Reg M-D OTS (Bo3)',
        format: 'Gen9ChampionsVGC2026RegMDBo3@@@Force Open Team Sheets',
        version: '0.11.3',
        gamesPerMatchup: 4,
        batchSize: 4,
        parallelTables: 2,
        hardware: 'GCP L4',
        status: 'scheduled',
        startsAt: now + 86400 * 7,
      });
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['vgc']);
      db.setAgentLadders('beta', ['vgc']);
      const vAlphaLadder = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmd'],
        now,
      });
      const vBetaLadder = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmd'],
        now,
      });
      db.applySubmissionStatus({versionId: vAlphaLadder.id, smokeStatus: 'passed', now});
      db.applySubmissionStatus({versionId: vBetaLadder.id, smokeStatus: 'passed', now});
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1480, se = 20, ranked_at = ? WHERE version_id = ?'
      ).run(now, vAlphaLadder.id);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1690, se = 20, ranked_at = ? WHERE version_id = ?'
      ).run(now, vBetaLadder.id);

      const vAlphaTour = db.createSubmission({
        agentId: alpha.id,
        version: '1.0-t',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0-t',
        sha256: 'c'.repeat(64),
        ladderIds: [],
        tournamentIds: ['bo3seed'],
        now: now + 1,
      });
      const vBetaTour = db.createSubmission({
        agentId: beta.id,
        version: '1.0-t',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0-t',
        sha256: 'd'.repeat(64),
        ladderIds: [],
        tournamentIds: ['bo3seed'],
        now: now + 2,
      });
      db.applySubmissionStatus({versionId: vAlphaTour.id, smokeStatus: 'passed', now: now + 3});
      db.applySubmissionStatus({versionId: vBetaTour.id, smokeStatus: 'passed', now: now + 4});
      db.seedTournamentEntrants('bo3seed');

      const seeded = db.getTournamentEntrants('bo3seed');
      expect(seeded.map(e => [e.seed, e.agentSlug])).toEqual([
        [1, 'beta'],
        [2, 'alpha'],
      ]);
    } finally {
      db.close();
    }
  });
});

describe('byot Bo3 ladder ratings replay', () => {
  const NOW = 1_760_000_000;
  const LID = 'gen9championsvgc2026regmdbo3';

  function createByotFixture() {
    const db = new database.Database(':memory:', {now: NOW});
    db.syncLaddersFromYaml(`
- name: VGC
  id: ${LID}
  format: gen9championsvgc2026regmdbo3
  version: 0.11.3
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
- name: Gamma
  active: 2026
  arena: {qualified: true, owners: {c: c.3}}
`, undefined, NOW);
    const versions: number[] = [];
    for (const [slug, hashChar] of [['alpha', 'a'], ['beta', 'b'], ['gamma', 'c']] as const) {
      db.setAgentLadders(slug, ['vgc'], NOW);
      const ag = db.getAgentBySlug(slug)!;
      const v = db.createSubmission({
        agentId: ag.id,
        version: '1.0',
        package: 'bundle',
        url: `https://example.com/${slug}.tar.zst`,
        sha256: hashChar.repeat(64),
        ladderIds: [LID],
        now: NOW,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: NOW + 10});
      versions.push(v.id);
    }
    db.setLadderAnchor(LID, 'beta', '1.0', NOW + 20);
    const side = {peakRam: 256, bankSeconds: 120, initMillis: 300, meanTurnMillis: 100};
    const play = (
      id: string,
      p1Idx: number,
      p2Idx: number,
      seq: Array<'W' | 'L' | 'T'>,
      completedAt: number
    ) => {
      const wins = seq.filter(x => x === 'W').length;
      const losses = seq.filter(x => x === 'L').length;
      const outcome: 'W' | 'L' | 'T' = wins > losses ? 'W' : losses > wins ? 'L' : 'T';
      db.recordCompletedMatch({
        match: {
          id,
          ladderId: LID,
          p1VersionId: versions[p1Idx],
          p2VersionId: versions[p2Idx],
          seed: '1,2,3,4',
          outcome,
          category: seq.join(''),
          games: seq.map((gOut, idx) => ({
            gameNumber: idx + 1,
            seed: idx === 0 ? '1,2,3,4' : `1,2,3,4:g${idx + 1}`,
            outcome: gOut,
            turns: 8,
            endReason: gOut === 'T' ? 'tie' : 'win',
            p1: idx === 0 ? side : {...side, initMillis: 0},
            p2: idx === 0 ? side : {...side, initMillis: 0},
          })),
          completedAt,
        },
      });
    };
    return {db, versions, play};
  }

  test('replays byot Bo3 sweeps, 3-game series, ties identically to live ingestion', () => {
    const {db, versions, play} = createByotFixture();
    try {
      play('bo3-1', 0, 1, ['W', 'W'], NOW + 100);
      play('bo3-2', 0, 2, ['W', 'L', 'W'], NOW + 200);
      play('bo3-3', 1, 2, ['W', 'T', 'L'], NOW + 300);
      play('bo3-4', 2, 0, ['L', 'W', 'L'], NOW + 400);
      play('bo3-5', 2, 1, ['L', 'L'], NOW + 500);

      const beforeEntries = db.getLeaderboardEntries(LID);
      const beforePairs = db.getPairAggregatesForLadder(LID);
      expect(beforeEntries.find(e => e.versionId === versions[0])!.elo)
        .toBeGreaterThan(beforeEntries.find(e => e.versionId === versions[1])!.elo);
      expect(beforeEntries.find(e => e.versionId === versions[1])!.split).toBe(1);

      db.replayLadderRatings(LID);
      const afterEntries = db.getLeaderboardEntries(LID);
      const afterPairs = db.getPairAggregatesForLadder(LID);
      expect(afterPairs).toEqual(beforePairs);
      for (const b of beforeEntries) {
        const a = afterEntries.find(e => e.versionId === b.versionId)!;
        expect(a.elo).toBeCloseTo(b.elo, 8);
        expect(a.se).toBeCloseTo(b.se, 8);
        expect(a.gxe).toBeCloseTo(b.gxe, 8);
        expect([a.matches, a.ww, a.split, a.ll]).toEqual([b.matches, b.ww, b.split, b.ll]);
      }
    } finally {
      db.close();
    }
  });

  test('preserves quarantined entry replay parity on byot Bo3 ladders', () => {
    const {db, versions, play} = createByotFixture();
    try {
      play('bo3-q1', 0, 1, ['W', 'W'], NOW + 100);
      play('bo3-q2', 1, 2, ['W', 'L', 'W'], NOW + 200);
      db.quarantineVersion('gamma', '1.0', 'broken /utm', NOW + 250);
      play('bo3-q3', 0, 1, ['L', 'W', 'W'], NOW + 300);

      const queryRows = () => db.db.prepare(
        'SELECT version_id, role, elo FROM ladder_entries WHERE ladder_id = ? ORDER BY version_id'
      ).all(LID) as Array<{version_id: number; role: string; elo: number}>;
      const before = queryRows();
      db.replayLadderRatings(LID);
      const after = queryRows();
      for (const b of before) {
        const a = after.find(e => e.version_id === b.version_id)!;
        expect(a.role).toBe(b.role);
        expect(a.elo).toBeCloseTo(b.elo, 8);
      }
      expect(after.find(e => e.version_id === versions[2])!.role).toBe('quarantined');
    } finally {
      db.close();
    }
  });
});
