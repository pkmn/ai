import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';

import {Database, estimateSideGameThinkSeconds, resolveMatchDuration} from '../db';
import * as render from '../server/render';
import * as stats from '../server/stats';
import * as util from '../static/util';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-stats-test-'));
}

describe('stats & metrics', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, {recursive: true, force: true});
    }
  });

  test('resolves exact duration from game millis, startedAt, or turn-latency estimate', () => {
    expect(resolveMatchDuration({
      startedAt: 1000,
      completedAt: 1500,
      game1DurationMillis: 120_000,
      game2DurationMillis: 180_000,
      estimatedSeconds: 200,
    })).toEqual({seconds: 300, estimated: false});

    expect(resolveMatchDuration({
      startedAt: 1000,
      completedAt: 1420,
      estimatedSeconds: 200,
    })).toEqual({seconds: 420, estimated: false});

    expect(resolveMatchDuration({
      completedAt: 1500,
      estimatedSeconds: 215,
    })).toEqual({seconds: 215, estimated: true});

    expect(estimateSideGameThinkSeconds(10, 500, 300, 200)).toBeCloseTo(2.8, 6);
  });

  test('computes pools familiarity, neutral pool strength, sweeps, and privacy gating', () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const dbPath = path.join(dir, 'arena.sqlite');
    const db = new Database(dbPath);
    const raw = new DatabaseSync(dbPath);
    const now = 1_800_000_000;

    db.syncLaddersFromYaml(
      `
- name: VGC
  format: gen9championsvgc2026regmc
  id: vgc2026
  team: pools
  status: active
  teams: 1
`,
      now - 86400 * 5
    );

    db.syncProjectsFromYaml(
      `
- name: Alpha
  arena:
    owners:
      alice: alice.1001
- name: Beta
  arena:
    owners:
      bob: bob.1002
- name: Gamma
  arena:
    owners:
      carol: carol.1003
- name: Delta
  arena:
    owners:
      dave: dave.1004
`,
      dir,
      now - 60_000
    );

    const a1 = db.getAgentBySlug('alpha')!;
    const a2 = db.getAgentBySlug('beta')!;
    const a3 = db.getAgentBySlug('gamma')!;
    const a4 = db.getAgentBySlug('delta')!;
    for (const a of [a1, a2, a3, a4]) {
      db.setAgentLadders(a.id, ['vgc']);
    }

    const tA =
      'Incineroar||sitrusberry|intimidate|' +
      'fakeout,flareblitz,partingshot,protect|Careful||||||50|';
    const tB =
      'Flutter Mane||boosterenergy|protosynthesis|' +
      'moonblast,shadowball,icywind,protect|Timid||||||50|';
    const tC =
      'Rillaboom||assaultvest|grassysurge|' +
      'fakeout,woodhammer,grassyglide,uturn|Adamant||||||50|';
    const tD =
      'Urshifu||mysticwater|unseenfist|' +
      'surgingstrikes,closecombat,aquajet,detect|Adamant||||||50|';

    const seedVersion = (agentId: number, sha: string, team: string) => {
      const sub = db.createSubmission({
        agentId,
        version: '1.0.0',
        package: 'bundle',
        url: `https://example.com/${agentId}`,
        sha256: sha.repeat(64),
        ladderIds: ['vgc2026'],
        teamsByLadder: {vgc2026: [team]},
        now: now - 50_000,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: now - 49_000});
      return sub;
    };

    const v1 = seedVersion(a1.id, 'a', tA);
    const v2 = seedVersion(a2.id, 'b', tB);
    const v3 = seedVersion(a3.id, 'c', tC);
    const v4 = seedVersion(a4.id, 'd', tD);

    const hA = util.hashTeam(tA);
    const hB = util.hashTeam(tB);
    const hC = util.hashTeam(tC);

    const baseSide = {
      p1Game1PeakRam: 400, p1Game2PeakRam: 400,
      p2Game1PeakRam: 400, p2Game2PeakRam: 400,
      p1Game1BankSeconds: 380, p1Game2BankSeconds: 380,
      p2Game1BankSeconds: 380, p2Game2BankSeconds: 380,
      p1Game1InitMillis: 200, p1Game2InitMillis: 200,
      p2Game1InitMillis: 200, p2Game2InitMillis: 200,
      p1Game1TeamPreviewMillis: 300, p1Game2TeamPreviewMillis: 300,
      p2Game1TeamPreviewMillis: 300, p2Game2TeamPreviewMillis: 300,
      p1Game1MeanTurnMillis: 200, p1Game2MeanTurnMillis: 200,
      p2Game1MeanTurnMillis: 100, p2Game2MeanTurnMillis: 100,
    };

    // Match 1: Alpha vs Beta; Team 1 = Alpha's own (`P1:hA`), Team 2 = Gamma's (`hC`).
    // Alpha wins G1 (piloting own), loses G2 (facing own) -> WL split (Team A went 2-0 sweep!).
    db.recordCompletedMatch({
      match: {
        ...baseSide,
        id: 'vgc-1',
        ladderId: 'vgc2026',
        p1VersionId: v1.id,
        p2VersionId: v2.id,
        seed: '1,2,3,4',
        p1TeamLabel: `P1:${hA}`,
        p2TeamLabel: hC,
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 10,
        game2Turns: 12,
        game1EndReason: 'win',
        game2EndReason: 'win',
        p1Game1Pokemon: [
          {percent: 80, color: 'green'},
          {percent: 50, color: 'yellow'},
          {percent: 0, color: 'fainted'},
        ],
        p2Game2Pokemon: [{percent: 40, color: 'yellow'}, {percent: 0, color: 'fainted'}],
        game1WinHistory: [{turn: 1, p1: 0.8, p2: 0.2}],
        game2WinHistory: [{turn: 1, p1: 0.2, p2: 0.8}],
        startedAt: now - 3600,
        game1DurationMillis: 120_000,
        game2DurationMillis: 180_000,
        completedAt: now - 3300,
      },
    });

    // Match 2: Gamma vs Delta; Team 1 = Alpha's (`hA`), Team 2 = Beta's (`hB`).
    // Neutral pilots for both Alpha and Beta; WL split means Alpha's team sweeps 2-0.
    db.recordCompletedMatch({
      match: {
        ...baseSide,
        id: 'vgc-2',
        ladderId: 'vgc2026',
        p1VersionId: v3.id,
        p2VersionId: v4.id,
        seed: '1,2,3,5',
        p1TeamLabel: hA,
        p2TeamLabel: hB,
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 8,
        game2Turns: 10,
        game1EndReason: 'win',
        game2EndReason: 'timeout',
        startedAt: now - 1800,
        game1DurationMillis: 90_000,
        game2DurationMillis: 150_000,
        completedAt: now - 1560,
      },
    });

    const ladder = db.getLadder('vgc2026')!;
    const entries = db.getLeaderboardEntries('vgc2026');
    const data = stats.computeLadder({
      db,
      ladder,
      entries,
      resolveHref: slug => `/projects/${slug}/`,
      nowSeconds: now,
    });

    expect(data.summary.matches).toBe(2);
    expect(data.summary.decisivePercent).toBeCloseTo(0, 3);
    expect(data.summary.avgMatchSeconds).toBeCloseTo(270, 3);
    expect(data.summary.cleanPercent).toBeCloseTo(75, 3);
    expect(data.poolsPublic).toBe(false);

    const alphaFam = data.familiarity!.find(f => f.agentId === a1.id)!;
    expect(alphaFam.own.matches).toBe(1);
    expect(alphaFam.pilotOwnPercent).toBeCloseTo(100, 3);
    expect(alphaFam.faceOwnPercent).toBeCloseTo(0, 3);

    const betaFam = data.familiarity!.find(f => f.agentId === a2.id)!;
    expect(betaFam.opp.matches).toBe(1);
    expect(betaFam.opp.scorePercent).toBeCloseTo(50, 3);

    // Privacy gate: active pools ladders batch poolStrength every 50 matches (empty before 50).
    expect(data.poolStrength).toEqual([]);
    expect(data.poolsBatch).toEqual({size: stats.POOLS_BATCH_SIZE, matches: 2});
    const activeLadderHtml = String(stats.renderLadderSection(data));
    expect(activeLadderHtml).toContain('48/50 matches remaining for first batch');

    // Agent Elo CI, Decisive %, & per-turn Brier calibration check.
    const alphaCompute = data.agents.find(a => a.agentId === a1.id)!;
    expect(alphaCompute.eloCi).toBeGreaterThan(0);
    expect(alphaCompute.decisivePercent).toBeCloseTo(0, 3);
    expect(alphaCompute.brier).toBeCloseTo(0.04, 4);

    // Arena-wide stats aggregation check.
    const arenaData = stats.computeArena({
      db,
      resolveHref: slug => `/projects/${slug}/`,
      nowSeconds: now,
    });
    expect(arenaData.totalMatches).toBe(2);
    expect(arenaData.matches24h).toBe(2);
    expect(arenaData.ladders).toHaveLength(1);
    expect(arenaData.daily.length).toBeGreaterThanOrEqual(1);

    // Archived privacy unlock: individual teams appear only once archived.
    raw.prepare("UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = ?")
      .run(now, 'vgc2026');
    const archivedData = stats.computeLadder({
      db,
      ladder: db.getLadder('vgc2026')!,
      entries: db.getLeaderboardEntries('vgc2026'),
      resolveHref: slug => `/projects/${slug}/`,
      nowSeconds: now,
    });
    expect(archivedData.poolsPublic).toBe(true);
    expect(archivedData.poolsBatch).toBeUndefined();
    const archivedAlphaPool = archivedData.poolStrength!.find(p => p.agentId === a1.id)!;
    expect(archivedAlphaPool.games).toBe(4);
    expect(archivedAlphaPool.neutralGames).toBe(2);
    expect(archivedAlphaPool.neutralPercent).toBeCloseTo(100, 3);
    expect(archivedAlphaPool.mirrorWins).toBe(2);
    expect(archivedAlphaPool.mirrorLosses).toBe(0);
    expect(archivedAlphaPool.authorDelta).toBeCloseTo(0, 3);
    expect(archivedAlphaPool.teams?.length).toBe(1);
    expect(archivedAlphaPool.teams![0].species).toContain('Incineroar');

    // Smoke-test rendered HTML for sortable tables, no arrows, no Margin, no --hl-number.
    const html = stats.renderArenaPage({
      data: arenaData,
      renderer: {
        render: ({content}: {content: unknown}) => String(content),
      } as unknown as Parameters<typeof stats.renderArenaPage>[0]['renderer'],
      style: render.ARENA_STYLE,
    });
    expect(html).toContain('id="throughput-svg"');
    expect(html).toContain('id="scatter-svg"');
    expect(html).toContain('id="stats-ladders-table"');
    expect(html).toContain('>Decisive<');
    expect(html).not.toContain('>Margin<');
    expect(html).not.toContain('sort-ind');
    expect(html).not.toContain('--hl-number');

    const ladderHtml = String(stats.renderLadderSection(archivedData));
    expect(ladderHtml).toContain('>Opponent<');
    expect(ladderHtml).toContain('turns');
    expect(ladderHtml).toContain('games)');
    expect(ladderHtml).not.toContain('>Margin<');

    raw.close();
    db.close();
  });
});
