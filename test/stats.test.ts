import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';

import {
  Database,
  MatchGameInput,
  MatchGameSideInput,
  WinHistoryPoint,
  estimateSideGameThinkSeconds,
  resolveMatchDuration,
} from '../db';
import {buildReignRowsHtml} from '../server/profile/stats';
import type * as ratings from '../server/ratings';
import * as render from '../server/render';
import * as stats from '../server/stats';
import * as statsUi from '../static/ui/stats';
import * as util from '../static/util';

const NOW = 1_800_000_000;

const TEAM_A =
  'Incineroar||sitrusberry|intimidate|' +
  'fakeout,flareblitz,partingshot,protect|Careful||||||50|';
const TEAM_B =
  'Flutter Mane||boosterenergy|protosynthesis|' +
  'moonblast,shadowball,icywind,protect|Timid||||||50|';
const TEAM_C =
  'Rillaboom||assaultvest|grassysurge|' +
  'fakeout,woodhammer,grassyglide,uturn|Adamant||||||50|';
const TEAM_D =
  'Urshifu||mysticwater|unseenfist|' +
  'surgingstrikes,closecombat,aquajet,detect|Adamant||||||50|';

const BASE_P1 = {
  peakRam: 400, bankSeconds: 380, initMillis: 200, teamPreviewMillis: 300, meanTurnMillis: 200,
};
const BASE_P2 = {
  peakRam: 400, bankSeconds: 380, initMillis: 200, teamPreviewMillis: 300, meanTurnMillis: 100,
};

function mkGame(
  outcome: ratings.GameOutcome,
  turns: number,
  endReason = 'win',
  opts?: {
    durationMillis?: number;
    winHistory?: WinHistoryPoint[];
    p1?: Partial<MatchGameSideInput>;
    p2?: Partial<MatchGameSideInput>;
  }
): MatchGameInput {
  return {
    outcome,
    turns,
    endReason,
    ...(opts?.durationMillis !== undefined ? {durationMillis: opts.durationMillis} : {}),
    ...(opts?.winHistory ? {winHistory: opts.winHistory} : {}),
    p1: {...BASE_P1, ...opts?.p1},
    p2: {...BASE_P2, ...opts?.p2},
  };
}

interface PoolsFixture {
  dir: string;
  db: Database;
  raw: DatabaseSync;
  agents: {a1: number; a2: number; a3: number; a4: number};
  versions: {v1: number; v2: number; v3: number; v4: number};
  hashes: {hA: string; hB: string; hC: string; hD: string};
  close: () => void;
}

function createPoolsFixture(seedDefaultMatches = true): PoolsFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-stats-test-'));
  const dbPath = path.join(dir, 'arena.sqlite');
  const db = new Database(dbPath);
  const raw = new DatabaseSync(dbPath);

  db.syncLaddersFromYaml(
    `
- name: VGC
  format: gen9championsvgc2026regmc
  id: vgc2026
  team: pools
  status: active
  teams: 1
`,
    NOW - 86400 * 5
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
    NOW - 60_000
  );

  const a1 = db.getAgentBySlug('alpha')!;
  const a2 = db.getAgentBySlug('beta')!;
  const a3 = db.getAgentBySlug('gamma')!;
  const a4 = db.getAgentBySlug('delta')!;
  for (const a of [a1, a2, a3, a4]) db.setAgentLadders(a.id, ['vgc']);

  const seedVersion = (agentId: number, sha: string, team: string) => {
    const sub = db.createSubmission({
      agentId,
      version: '1.0.0',
      package: 'bundle',
      url: `https://example.com/${agentId}`,
      sha256: sha.repeat(64),
      ladderIds: ['vgc2026'],
      teamsByLadder: {vgc2026: [team]},
      now: NOW - 50_000,
    });
    db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: NOW - 49_000});
    return sub.id;
  };

  const v1 = seedVersion(a1.id, 'a', TEAM_A);
  const v2 = seedVersion(a2.id, 'b', TEAM_B);
  const v3 = seedVersion(a3.id, 'c', TEAM_C);
  const v4 = seedVersion(a4.id, 'd', TEAM_D);

  const hA = util.hashTeam(TEAM_A);
  const hB = util.hashTeam(TEAM_B);
  const hC = util.hashTeam(TEAM_C);
  const hD = util.hashTeam(TEAM_D);

  if (seedDefaultMatches) {
    // Match 1: Alpha vs Beta; Team 1 = Alpha's own (`P1:hA`), Team 2 = Gamma's (`hC`).
    // Alpha wins G1 (piloting own), loses G2 (facing own) -> WL split (Team A wins mirror 2-0).
    db.recordCompletedMatch({
      match: {
        id: 'vgc-1',
        ladderId: 'vgc2026',
        p1VersionId: v1,
        p2VersionId: v2,
        seed: '1,2,3,4',
        p1TeamLabel: `P1:${hA}`,
        p2TeamLabel: hC,
        category: 'WL',
        games: [
          mkGame('W', 10, 'win', {
            durationMillis: 120_000,
            winHistory: [{turn: 1, p1: 0.8, p2: 0.2}],
            p1: {
              pokemon: [
                {percent: 80, color: 'green'},
                {percent: 50, color: 'yellow'},
                {percent: 0, color: 'fainted'},
              ],
            },
          }),
          mkGame('L', 12, 'win', {
            durationMillis: 180_000,
            winHistory: [{turn: 1, p1: 0.2, p2: 0.8}],
            p2: {pokemon: [{percent: 40, color: 'yellow'}, {percent: 0, color: 'fainted'}]},
          }),
        ],
        startedAt: NOW - 3600,
        completedAt: NOW - 3300,
      },
    });

    // Match 2: Gamma vs Delta; Team 1 = Alpha's (`hA`), Team 2 = Beta's (`hB`).
    // Neutral pilots for both Alpha and Beta; WL split means Alpha's team wins mirror 2-0.
    db.recordCompletedMatch({
      match: {
        id: 'vgc-2',
        ladderId: 'vgc2026',
        p1VersionId: v3,
        p2VersionId: v4,
        seed: '1,2,3,5',
        p1TeamLabel: hA,
        p2TeamLabel: hB,
        category: 'WL',
        games: [
          mkGame('W', 8, 'win', {durationMillis: 90_000}),
          mkGame('L', 10, 'timeout', {durationMillis: 150_000}),
        ],
        startedAt: NOW - 1800,
        completedAt: NOW - 1560,
      },
    });
  }

  return {
    dir,
    db,
    raw,
    agents: {a1: a1.id, a2: a2.id, a3: a3.id, a4: a4.id},
    versions: {v1, v2, v3, v4},
    hashes: {hA, hB, hC, hD},
    close: () => {
      raw.close();
      db.close();
      fs.rmSync(dir, {recursive: true, force: true});
    },
  };
}

describe('match duration helpers', () => {
  test('prefers exact game duration millis when present', () => {
    expect(resolveMatchDuration({
      startedAt: 1000,
      completedAt: 1500,
      gameDurationsMillis: [120_000, 180_000],
      estimatedSeconds: 200,
    })).toEqual({seconds: 300, estimated: false});
  });

  test('falls back to completedAt minus startedAt within two hours', () => {
    expect(resolveMatchDuration({
      startedAt: 1000,
      completedAt: 1420,
      estimatedSeconds: 200,
    })).toEqual({seconds: 420, estimated: false});
  });

  test('falls back to estimated duration when startedAt gap exceeds two hours', () => {
    expect(resolveMatchDuration({
      startedAt: 1000,
      completedAt: 10_000,
      estimatedSeconds: 215,
    })).toEqual({seconds: 215, estimated: true});
  });

  test('falls back to estimated duration when timing fields are absent', () => {
    expect(resolveMatchDuration({
      completedAt: 1500,
      estimatedSeconds: 215,
    })).toEqual({seconds: 215, estimated: true});
  });

  test('estimates side think seconds from init, preview, turn latency', () => {
    expect(estimateSideGameThinkSeconds(10, 500, 300, 200)).toBeCloseTo(2.8, 6);
  });
});

describe('stats computation', () => {
  test('computes ladder summary duration, clean rate, decisive rate', () => {
    const f = createPoolsFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      expect(data.summary.matches).toBe(2);
      expect(data.summary.decisivePercent).toBeCloseTo(0, 3);
      expect(data.summary.avgMatchSeconds).toBeCloseTo(270, 3);
      expect(data.summary.cleanPercent).toBeCloseTo(75, 3);
    } finally {
      f.close();
    }
  });

  test('computes pools familiarity splits across own vs opponent teams', () => {
    const f = createPoolsFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const alphaFam = data.familiarity!.find(r => r.agentId === f.agents.a1)!;
      expect(alphaFam.own.matches).toBe(1);
      expect(alphaFam.pilotOwnPercent).toBeCloseTo(100, 3);
      expect(alphaFam.faceOwnPercent).toBeCloseTo(0, 3);
      const betaFam = data.familiarity!.find(r => r.agentId === f.agents.a2)!;
      expect(betaFam.opp.matches).toBe(1);
      expect(betaFam.opp.scorePercent).toBeCloseTo(50, 3);
    } finally {
      f.close();
    }
  });

  test('withholds active pool strength below 50 matches', () => {
    const f = createPoolsFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      expect(data.poolsPublic).toBe(false);
      expect(data.poolStrength).toEqual([]);
      expect(data.poolsBatch).toEqual({size: stats.POOLS_BATCH_SIZE, matches: 2});
      const html = String(stats.renderLadderSection(data));
      expect(html).toContain('48/50 matches remaining for first batch');
    } finally {
      f.close();
    }
  });

  test('batches active pool strength at 50-match boundaries with rounded redacted rows', () => {
    const f = createPoolsFixture(false);
    try {
      const recordMatch = (idx: number, g1: ratings.GameOutcome, g2: ratings.GameOutcome) => {
        const cat = `${g1}${g2}` as ratings.MatchCategory;
        f.db.recordCompletedMatch({
          match: {
            id: `vgc-b-${idx}`,
            ladderId: 'vgc2026',
            p1VersionId: f.versions.v3,
            p2VersionId: f.versions.v4,
            seed: `1,2,3,${idx}`,
            p1TeamLabel: f.hashes.hA,
            p2TeamLabel: f.hashes.hB,
            category: cat,
            games: [
              mkGame(g1, 8, 'win', {durationMillis: 60_000}),
              mkGame(g2, 8, 'win', {durationMillis: 60_000}),
            ],
            startedAt: NOW - 5000 + idx * 10,
            completedAt: NOW - 4900 + idx * 10,
          },
        });
      };

      for (let i = 1; i <= 50; i++) recordMatch(i, 'W', 'L');
      const at50 = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      expect(at50.poolsPublic).toBe(false);
      expect(at50.poolsBatch).toEqual({
        size: 50,
        matches: 50,
        updatedAt: NOW - 4900 + 50 * 10,
      });
      const alphaAt50 = at50.poolStrength!.find(p => p.agentId === f.agents.a1)!;
      expect(alphaAt50.neutralPercent).toBe(100);
      expect(alphaAt50.netWinPercent).toBe(100);
      expect(alphaAt50.games).toBeUndefined();
      expect(alphaAt50.neutralGames).toBeUndefined();
      expect(alphaAt50.mirrorWins).toBeUndefined();
      expect(alphaAt50.mirrorLosses).toBeUndefined();
      expect(alphaAt50.teams).toBeUndefined();

      // Match #51 flips outcome; active batch stays frozen until match #100.
      recordMatch(51, 'L', 'W');
      const at51 = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      expect(at51.poolsBatch?.matches).toBe(51);
      expect(at51.poolsBatch?.updatedAt).toBe(at50.poolsBatch?.updatedAt);
      expect(at51.poolStrength!.find(p => p.agentId === f.agents.a1)).toEqual(alphaAt50);
    } finally {
      f.close();
    }
  });

  test('unlocks live pool strength with team species on settling ladders', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare("UPDATE ladders SET status = 'settling' WHERE id = ?").run('vgc2026');
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      expect(data.poolsPublic).toBe(true);
      expect(data.poolsBatch).toBeUndefined();
      const alphaPool = data.poolStrength!.find(p => p.agentId === f.agents.a1)!;
      expect(alphaPool.games).toBe(4);
      expect(alphaPool.mirrorWins).toBe(2);
      expect(alphaPool.mirrorLosses).toBe(0);
      expect(alphaPool.teams?.[0].species).toContain('Incineroar');
    } finally {
      f.close();
    }
  });

  test('counts 1.5-0.5 tie-split mirror wins in archived pool strength', () => {
    const f = createPoolsFixture();
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-tie-win',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v3,
          p2VersionId: f.versions.v4,
          seed: '1,2,3,9',
          p1TeamLabel: f.hashes.hA,
          p2TeamLabel: f.hashes.hB,
          category: 'WT',
          games: [mkGame('W', 10, 'win'), mkGame('T', 10, 'tie')],
          completedAt: NOW - 1000,
        },
      });
      f.raw.prepare("UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = ?")
        .run(NOW, 'vgc2026');
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alphaPool = data.poolStrength!.find(p => p.agentId === f.agents.a1)!;
      expect(alphaPool.mirrorWins).toBe(3);
      expect(alphaPool.mirrorLosses).toBe(0);
      // Neutral = 3.5/4 = 87.5% (+37.5% edge); Author = 1/1 vs 50% Elo (+50%) => +12.5% synergy.
      expect(alphaPool.authorDelta).toBeCloseTo(12.5, 3);
    } finally {
      f.close();
    }
  });

  test('computes agent Elo CI with per-turn Brier calibration', () => {
    const f = createPoolsFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alpha = data.agents.find(a => a.agentId === f.agents.a1)!;
      expect(alpha.eloCi).toBeGreaterThan(0);
      expect(alpha.decisivePercent).toBeCloseTo(0, 3);
      expect(alpha.brier).toBeCloseTo(0.04, 4);
    } finally {
      f.close();
    }
  });

  test('classifies civil-war pools matches as own without counting author synergy', () => {
    const f = createPoolsFixture(false);
    try {
      f.raw.prepare('UPDATE ladder_entries SET matches = 25, se = 30 WHERE version_id = ?')
        .run(f.versions.v1);
      const later = NOW + 15 * 86400;
      const v1b = f.db.createSubmission({
        agentId: f.agents.a1,
        version: '1.1.0',
        package: 'bundle',
        url: 'https://example.com/a1b',
        sha256: 'e'.repeat(64),
        ladderIds: ['vgc2026'],
        now: later,
      }).id;
      f.db.applySubmissionStatus({versionId: v1b, smokeStatus: 'passed', now: later + 100});
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-cw',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v1,
          p2VersionId: v1b,
          seed: '1,2,3,7',
          p1TeamLabel: `P1:${f.hashes.hA}`,
          p2TeamLabel: f.hashes.hC,
          category: 'WL',
          games: [mkGame('W', 8), mkGame('L', 8)],
          completedAt: NOW - 1000,
        },
      });
      f.raw.prepare("UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = ?")
        .run(NOW, 'vgc2026');
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alphaFams = data.familiarity!.filter(r => r.agentId === f.agents.a1);
      expect(alphaFams.map(r => [r.version, r.own.matches, r.opp.matches])).toEqual([
        ['1.0.0', 1, 0],
        ['1.1.0', 1, 0],
      ]);
      const alphaPool = data.poolStrength!.find(p => p.agentId === f.agents.a1)!;
      expect(alphaPool.authorGames).toBe(0);
    } finally {
      f.close();
    }
  });

  test('omits expectedOwnPercent when fewer than four playable rosters exist', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare("UPDATE agents SET status = 'disabled' WHERE id = ?").run(f.agents.a4);
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      expect(data.expectedOwnPercent).toBeUndefined();
      expect(data.familiarity!.every(r => r.expectedOwnPercent === undefined)).toBe(true);
    } finally {
      f.close();
    }
  });

  test('adjusts per-row familiarity mix target for same-project matches (e.g. anchor)', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare('UPDATE ladder_entries SET matches = 25, se = 30 WHERE version_id = ?')
        .run(f.versions.v1);
      const later = NOW + 15 * 86400;
      const anchorId = f.db.createSubmission({
        agentId: f.agents.a1,
        version: '0.0.1',
        package: 'bundle',
        url: 'https://example.com/a1-anchor',
        sha256: 'c'.repeat(64),
        ladderIds: ['vgc2026'],
        now: later,
      }).id;
      f.db.applySubmissionStatus({versionId: anchorId, smokeStatus: 'passed', now: later + 100});
      f.raw.prepare(
        'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
      ).run('vgc2026', anchorId);
      // Same-project match between Alpha 1.0.0 and Alpha 0.0.1 (anchor): dealt two third-party
      // rosters (`hC`, `hD`), which always count as Unknown (0/0/100%).
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-anchor-cw',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v1,
          p2VersionId: anchorId,
          seed: '1,2,3,9',
          p1TeamLabel: f.hashes.hC,
          p2TeamLabel: f.hashes.hD,
          category: 'WL',
          games: [mkGame('W', 8), mkGame('L', 8)],
          completedAt: NOW - 1000,
        },
      });
      const ladder = f.db.getLadder('vgc2026')!;
      const entries = f.db.getLeaderboardEntries('vgc2026');
      const data = stats.computeLadder({
        db: f.db,
        ladder,
        entries,
        nowSeconds: NOW,
      });
      // 4 distinct active project rosters -> base cross-agent target is 2/4 = 50% (50/50/0%).
      expect(data.expectedOwnPercent).toBeCloseTo(50, 3);
      const v1Fam = data.familiarity!.find(r => r.versionId === f.versions.v1)!;
      const anchorFam = data.familiarity!.find(r => r.versionId === anchorId)!;
      const betaFam = data.familiarity!.find(r => r.versionId === f.versions.v2)!;
      // Alpha 1.0.0: 1 cross-agent + 1 same-project -> (1/2) * 50% = 25% (25/25/50%).
      expect(v1Fam.expectedOwnPercent).toBeCloseTo(25, 3);
      // Alpha 0.0.1 (anchor): 0 cross-agent + 1 same-project -> 0% (0/0/100%).
      expect(anchorFam.expectedOwnPercent).toBeCloseTo(0, 3);
      // Beta 1.0.0: 0 same-project -> full 50% (50/50/0%).
      expect(betaFam.expectedOwnPercent).toBeCloseTo(50, 3);

      const ladderHtml = String(stats.renderLadderSection(data));
      expect(ladderHtml).toContain('Own / Opponent / Unknown match share (target 50/50/0%)');
      expect(ladderHtml).toContain('Own / Opponent / Unknown match share (target 25/25/50%)');
      expect(ladderHtml).toContain('Own / Opponent / Unknown match share (target 0/0/100%)');

      // Profile pool sections & JSON also use the per-version / per-agent adjusted targets.
      const alpha = f.db.getAgentById(f.agents.a1)!;
      const v1Metrics = stats.computeAgentLadder({
        db: f.db,
        agent: alpha,
        ladder,
        entries,
        versionId: f.versions.v1,
        nowSeconds: NOW,
      })!;
      expect(v1Metrics.expectedOwnPercent).toBeCloseTo(25, 3);

      const sections = stats.computeProfilePoolSections({
        db: f.db,
        agent: alpha,
        ladder,
        entries,
        agentEntries: [
          {versionId: f.versions.v1, version: '1.0.0'},
          {versionId: anchorId, version: '0.0.1'},
        ],
        nowSeconds: NOW,
      });
      // `all` tab counts 1 cross-agent + 2 same-project appearances: (1/3) * 50% = 16.67% -> 17%.
      expect(sections.all).toContain('Expected Own/Opponent/Unknown: 17/17/66%');
      expect(sections['1.0.0']).toContain('Expected Own/Opponent/Unknown: 25/25/50%');
      expect(sections['0.0.1']).toContain('Expected Own/Opponent/Unknown: 0/0/100%');
    } finally {
      f.close();
    }
  });

  test('computes Arena-wide stats matching lightweight hub vitals', () => {
    const f = createPoolsFixture();
    try {
      const arenaData = stats.computeArena({
        db: f.db,
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const hub = stats.computeHubVitals(f.db, NOW);
      expect(arenaData.totalMatches).toBe(2);
      expect(arenaData.matches24h).toBe(2);
      expect(arenaData.ladders).toHaveLength(1);
      expect(arenaData.daily.length).toBeGreaterThanOrEqual(1);
      expect(hub.totalMatches).toBe(arenaData.totalMatches);
      expect(hub.avgPerDay7d).toBeCloseTo(arenaData.avgPerDay7d, 4);
      expect(hub.avgMatchSeconds).toBeCloseTo(arenaData.avgMatchSeconds, 4);
      expect(hub.totalWallSeconds).toBeCloseTo(arenaData.totalWallSeconds, 4);
      expect(hub.cleanPercent).toBeCloseTo(arenaData.cleanPercent, 4);
    } finally {
      f.close();
    }
  });

  test('renders Arena stats page HTML with interactive charts', () => {
    const f = createPoolsFixture();
    try {
      const arenaData = stats.computeArena({
        db: f.db,
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const html = stats.renderArenaPage({
        data: arenaData,
        renderer: {
          render: ({content}: {content: unknown}) => String(content),
        } as unknown as Parameters<typeof stats.renderArenaPage>[0]['renderer'],
        style: render.ARENA_STYLE,
      });
      expect(html).toContain('id="throughput-svg"');
      expect(html).toContain('class="chart hide" id="scatter-svg"');
      expect(html).toContain('id="stats-ladders-table"');
      expect(html).toContain('data-col="0" data-type="num" data-asc="1">Ladder</th>');
      expect(html).toContain('data-sort="name">Agent</th>');
      expect(html).toContain('arena-stats-data');
      expect(html).toContain('>Decisive<');
      expect(html).not.toContain('>Margin<');
      expect(html).not.toContain('sort-ind');
      expect(html).not.toContain('--hl-number');
    } finally {
      f.close();
    }
  });

  test('renders archived ladder stats HTML with Wins plus Author Delta columns', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare("UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = ?")
        .run(NOW, 'vgc2026');
      const archivedData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection(archivedData));
      expect(html).toContain('data-col="0" data-type="str">Agent</th>');
      expect(html).toContain('data-col="1" data-type="str">Pool</th>');
      expect(html).toContain('>Opponent<');
      expect(html).toContain('>Wins<');
      expect(html).toContain('>Author Δ<');
      expect(html).not.toContain('>Sweeps<');
      expect(html).not.toContain('>Adj Δ<');
      expect(html).toContain('class="party-minisprites"');
      expect(html).toContain('aria-label="Incineroar"');
      expect(html).toContain('class="picon"');
      expect(html).toContain('games)');
    } finally {
      f.close();
    }
  });

  test('renders clickable Showdown export paste panels for archived pools', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare("UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = ?")
        .run(NOW, 'vgc2026');
      const archivedData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection(archivedData));
      expect(html).toContain('class="pool-team-btn"');
      expect(html).toContain('class="pool-team-paste hide"');
      expect(html).toContain('class="pool-paste-copy"');
      expect(html).toContain('<pre>');
      expect(html).not.toContain('teams.json');
    } finally {
      f.close();
    }
  });

  test('withholds team export paste panels while pools ladder is active', () => {
    const f = createPoolsFixture();
    try {
      const activeData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection(activeData));
      expect(html).not.toContain('class="pool-team-btn"');
      expect(html).not.toContain('class="pool-team-paste');
    } finally {
      f.close();
    }
  });

  test('renders pending profile Pool box before first 50 matches', () => {
    const f = createPoolsFixture();
    try {
      const ladder = f.db.getLadder('vgc2026')!;
      const entries = f.db.getLeaderboardEntries('vgc2026');
      const agent = f.db.getAgentBySlug('alpha')!;
      const sections = stats.computeProfilePoolSections({
        db: f.db,
        agent,
        ladder,
        entries,
        agentEntries: entries.filter(e => e.agentId === agent.id),
        resolveHref: slug => `/projects/${slug}/`,
        nowSeconds: NOW,
      });
      expect(sections.all).toContain('2/50 matches');
      expect(sections.all).toContain('Released every 50 matches');
    } finally {
      f.close();
    }
  });

  function setupMultiVersionLadderFixture() {
    const f = createPoolsFixture(false);
    // Give v1 enough matches to settle, then submit v1.1.0 (active challenger) and retire v0.9.0.
    f.raw.prepare(
      'UPDATE ladder_entries SET matches = 25, elo = 1620, se = 25 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run('vgc2026', f.versions.v1);
    const t2 = NOW + 15 * 86400;
    const v0 = f.db.createSubmission({
      agentId: f.agents.a1,
      version: '0.9.0',
      package: 'bundle',
      url: 'https://example.com/a1-090',
      sha256: 'f'.repeat(64),
      ladderIds: ['vgc2026'],
      now: t2,
    }).id;
    f.db.applySubmissionStatus({versionId: v0, smokeStatus: 'passed', now: t2 + 100});
    f.raw.prepare(
      "UPDATE ladder_entries SET role = 'retired', retired_at = ?, matches = 25, elo = 1500, " +
      'se = 25 WHERE ladder_id = ? AND version_id = ?'
    ).run(t2 + 500, 'vgc2026', v0);

    const t3 = t2 + 15 * 86400;
    const v1b = f.db.createSubmission({
      agentId: f.agents.a1,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://example.com/a1-110',
      sha256: 'e'.repeat(64),
      ladderIds: ['vgc2026'],
      now: t3,
    }).id;
    f.db.applySubmissionStatus({versionId: v1b, smokeStatus: 'passed', now: t3 + 100});
    f.raw.prepare(
      'UPDATE ladder_entries SET matches = 25, elo = 1560, se = 25 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run('vgc2026', v1b);

    const record = (
      id: string,
      p1VersionId: number,
      p2VersionId: number,
      turnMillis: number,
      g1: ratings.GameOutcome,
      g2: ratings.GameOutcome
    ) => {
      f.db.recordCompletedMatch({
        match: {
          id,
          ladderId: 'vgc2026',
          p1VersionId,
          p2VersionId,
          seed: '1,2,3,4',
          p1TeamLabel: `P1:${f.hashes.hA}`,
          p2TeamLabel: f.hashes.hC,
          category: `${g1}${g2}` as ratings.MatchCategory,
          games: [
            mkGame(g1, 10, 'win', {p1: {meanTurnMillis: turnMillis}}),
            mkGame(g2, 10, 'win', {p1: {meanTurnMillis: turnMillis}}),
          ],
          completedAt: NOW - 1000,
        },
      });
    };
    record('mv-1', f.versions.v1, f.versions.v2, 80, 'W', 'W');
    record('mv-2', v1b, f.versions.v3, 40, 'L', 'L');
    record('mv-3', v0, f.versions.v4, 250, 'W', 'L');
    return {f, v1b, v0};
  }

  test('computes per-version ladder Runtime rows with active, best, secondary flags', () => {
    const {f} = setupMultiVersionLadderFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alphaRows = data.agents
        .filter(a => a.agentId === f.agents.a1)
        .map(a => ({
          version: a.version,
          meanTurnMillis: a.meanTurnMillis,
          active: a.active,
          best: a.best,
          secondary: a.secondary,
        }))
        .sort((a, b) => a.version.localeCompare(b.version));
      expect(alphaRows).toEqual([
        {version: '0.9.0', meanTurnMillis: 250, active: false, best: false, secondary: false},
        {version: '1.0.0', meanTurnMillis: 80, active: true, best: true, secondary: false},
        {version: '1.1.0', meanTurnMillis: 40, active: true, best: false, secondary: true},
      ]);
    } finally {
      f.close();
    }
  });

  test('computes per-version ladder Familiarity rows with active, best, secondary flags', () => {
    const {f} = setupMultiVersionLadderFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alphaFam = data.familiarity!
        .filter(r => r.agentId === f.agents.a1)
        .map(r => ({
          version: r.version,
          matches: r.matches,
          active: r.active,
          best: r.best,
          secondary: r.secondary,
        }))
        .sort((a, b) => a.version.localeCompare(b.version));
      expect(alphaFam).toEqual([
        {version: '0.9.0', matches: 1, active: false, best: false, secondary: false},
        {version: '1.0.0', matches: 1, active: true, best: true, secondary: false},
        {version: '1.1.0', matches: 1, active: true, best: false, secondary: true},
      ]);
    } finally {
      f.close();
    }
  });

  test('marks retired project pools inactive in Team Pools', () => {
    const f = createPoolsFixture();
    try {
      f.raw.prepare("UPDATE ladders SET status = 'settling' WHERE id = ?").run('vgc2026');
      f.raw.prepare(
        "UPDATE ladder_entries SET role = 'retired', retired_at = ? " +
        'WHERE ladder_id = ? AND version_id = ?'
      ).run(NOW - 500, 'vgc2026', f.versions.v2);
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alphaPool = data.poolStrength!.find(p => p.agentId === f.agents.a1)!;
      const betaPool = data.poolStrength!.find(p => p.agentId === f.agents.a2)!;
      expect({active: alphaPool.active, best: alphaPool.best}).toEqual({active: true, best: true});
      expect({active: betaPool.active, best: betaPool.best}).toEqual({active: false, best: false});
      const html = String(stats.renderLadderSection(data));
      expect(html).toContain('data-retired="true"');
      expect(html).toContain('(retired)');
    } finally {
      f.close();
    }
  });

  test('renders retired Stats rows hidden by default with filter data attributes', () => {
    const {f} = setupMultiVersionLadderFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection(data));
      const runPane = /data-stats-pane="run"[^>]*>([\s\S]*?)<\/div>\s*<script\b/.exec(html)![1];
      const trs = Array.from(runPane.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g), m => m[0]);
      const tr10 = trs.find(r => r.includes('<code class="muted">1.0.0</code>') &&
        r.includes('Alpha'))!;
      const tr11 = trs.find(r => r.includes('<code class="muted">1.1.0</code>'))!;
      const tr09 = trs.find(r => r.includes('<code class="muted">0.9.0</code>'))!;

      expect(tr10).toContain('data-active="true"');
      expect(tr10).toContain('data-best="true"');
      expect(tr10).not.toContain('secondary');

      expect(tr11).toContain('data-active="true"');
      expect(tr11).not.toContain('data-best="true"');
      expect(tr11).toContain('class="provisional secondary"');

      expect(tr09).toContain('data-retired="true"');
      expect(tr09).toContain('class="secondary hide"');
      expect(tr09).toContain('(retired)');
    } finally {
      f.close();
    }
  });

  test('styles provisional Stats rows italic without bolding the agent name', () => {
    const f = createPoolsFixture();
    try {
      // Fixture agents have only 1–2 matches (< 20), so all active entries are provisional.
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alpha = data.agents.find(a => a.agentId === f.agents.a1)!;
      expect(alpha.provisional).toBe(true);
      const html = String(stats.renderLadderSection(data));
      const runPane = /data-stats-pane="run"[^>]*>([\s\S]*?)<\/div>\s*<script\b/.exec(html)![1];
      const trAlpha = Array.from(
        runPane.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g),
        m => m[0]
      ).find(r => r.includes('Alpha'))!;
      expect(trAlpha).toContain('class="provisional"');
      expect(trAlpha).toContain('title="Provisional (SE &gt; 30 Elo)"');
      expect(trAlpha).not.toContain('<strong>Alpha</strong>');
    } finally {
      f.close();
    }
  });

  test('computes zero-sum paired ΔBrier strictly on shared turns', () => {
    const f = createPoolsFixture(false);
    try {
      // Turn 1 is shared (Alpha BS = 0.01, Beta BS = 0.16 => Δ = -0.15).
      // Turn 2 has only Alpha (BS = 0.25) and must be excluded from paired ΔBrier.
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-paired-1',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v1,
          p2VersionId: f.versions.v2,
          seed: '1,2,3,10',
          p1TeamLabel: `P1:${f.hashes.hA}`,
          p2TeamLabel: f.hashes.hC,
          category: 'WW',
          games: [
            mkGame('W', 6, 'win', {winHistory: [{turn: 1, p1: 0.9, p2: 0.4}, {turn: 2, p1: 0.5}]}),
            mkGame('W', 6, 'win', {winHistory: [{turn: 1, p1: 0.9, p2: 0.4}]}),
          ],
          completedAt: NOW - 1000,
        },
      });
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alpha = data.agents.find(a => a.agentId === f.agents.a1)!;
      const beta = data.agents.find(a => a.agentId === f.agents.a2)!;
      expect(alpha.brierDelta).toBeCloseTo(-0.075, 5);
      expect(beta.brierDelta).toBeCloseTo(0.075, 5);
    } finally {
      f.close();
    }
  });

  test('adjusts paired ΔBrier for imbalanced schedules via graph least squares', () => {
    const f = createPoolsFixture(false);
    try {
      // Exact differences: BS(A) - BS(B) = -0.03 (1 match), BS(B) - BS(C) = -0.06 (5 matches).
      // Exact zero-mean solution is A = -0.04, B = -0.01, C = +0.05 (naive mean would misrank B
      // ahead of A due to farming 5 matches against C).
      const addMatch = (
        id: string,
        p1VersionId: number,
        p2VersionId: number,
        p1Win: number,
        p2Win: number,
        idx: number
      ) => {
        f.db.recordCompletedMatch({
          match: {
            id,
            ladderId: 'vgc2026',
            p1VersionId,
            p2VersionId,
            seed: `1,2,3,${20 + idx}`,
            p1TeamLabel: f.hashes.hA,
            p2TeamLabel: f.hashes.hB,
            category: 'WW',
            games: [
              mkGame('W', 8, 'win', {winHistory: [{turn: 1, p1: p1Win, p2: p2Win}]}),
              mkGame('W', 8, 'win', {winHistory: [{turn: 1, p1: p1Win, p2: p2Win}]}),
            ],
            completedAt: NOW - 1000 + idx,
          },
        });
      };
      // BS(A) = (0.9 - 1)^2 = 0.01, BS(B) = (0.2 - 0)^2 = 0.04 => Δ(A, B) = -0.03
      addMatch('vgc-ab-1', f.versions.v1, f.versions.v2, 0.9, 0.2, 0);
      // BS(B) = (0.8 - 1)^2 = 0.04, BS(C) = (Math.sqrt(0.10) - 0)^2 = 0.10 => Δ(B, C) = -0.06
      const cProb = Math.sqrt(0.10);
      for (let i = 0; i < 5; i++) {
        addMatch(`vgc-bc-${i}`, f.versions.v2, f.versions.v3, 0.8, cProb, i + 1);
      }

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alpha = data.agents.find(a => a.agentId === f.agents.a1)!;
      const beta = data.agents.find(a => a.agentId === f.agents.a2)!;
      const gamma = data.agents.find(a => a.agentId === f.agents.a3)!;
      expect(alpha.brierDelta).toBeCloseTo(-0.04, 5);
      expect(beta.brierDelta).toBeCloseTo(-0.01, 5);
      expect(gamma.brierDelta).toBeCloseTo(0.05, 5);
    } finally {
      f.close();
    }
  });

  test('omits paired ΔBrier when no opponent reports win probability', () => {
    const f = createPoolsFixture(false);
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-solo-brier',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v1,
          p2VersionId: f.versions.v2,
          seed: '1,2,3,30',
          p1TeamLabel: `P1:${f.hashes.hA}`,
          p2TeamLabel: f.hashes.hC,
          category: 'WL',
          games: [
            mkGame('W', 6, 'win', {winHistory: [{turn: 1, p1: 0.8}]}),
            mkGame('L', 6, 'win', {winHistory: [{turn: 1, p1: 0.2}]}),
          ],
          completedAt: NOW - 500,
        },
      });
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const alpha = data.agents.find(a => a.agentId === f.agents.a1)!;
      expect(alpha.brier).toBeCloseTo(0.04, 4);
      expect(alpha.brierDelta).toBeUndefined();
      const html = String(stats.renderLadderSection(data));
      expect(html).not.toContain('ΔBrier');
    } finally {
      f.close();
    }
  });

  test('renders ΔBrier column in ladder runtime table', () => {
    const f = createPoolsFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection(data));
      expect(html).toContain('>ΔBrier<');
      expect(html).toContain('0.000');
    } finally {
      f.close();
    }
  });

  test('preserves paired ΔBrier when filtering a single version in computeAgentLadder', () => {
    const f = createPoolsFixture(false);
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-ver-paired',
          ladderId: 'vgc2026',
          p1VersionId: f.versions.v1,
          p2VersionId: f.versions.v2,
          seed: '1,2,3,40',
          p1TeamLabel: `P1:${f.hashes.hA}`,
          p2TeamLabel: f.hashes.hC,
          category: 'WW',
          games: [
            mkGame('W', 6, 'win', {winHistory: [{turn: 1, p1: 0.9, p2: 0.4}]}),
            mkGame('W', 6, 'win', {winHistory: [{turn: 1, p1: 0.9, p2: 0.4}]}),
          ],
          completedAt: NOW - 500,
        },
      });
      const metrics = stats.computeAgentLadder({
        db: f.db,
        agent: f.db.getAgentBySlug('alpha')!,
        ladder: f.db.getLadder('vgc2026')!,
        entries: f.db.getLeaderboardEntries('vgc2026'),
        versionId: f.versions.v1,
        nowSeconds: NOW,
      });
      expect(metrics?.brierDelta).toBeCloseTo(-0.075, 5);
    } finally {
      f.close();
    }
  });

  function createMultiLadderFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-stats-multi-'));
    const dbPath = path.join(dir, 'arena.sqlite');
    const db = new Database(dbPath);
    const raw = new DatabaseSync(dbPath);

    db.syncLaddersFromYaml(
      `
- name: RBY
  format: gen1ou
  id: rby2026
  team: harvested
  status: active
- name: VGC
  format: gen9championsvgc2026regmc
  id: vgc2026
  team: pools
  status: active
  teams: 1
`,
      NOW - 86400 * 5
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
`,
      dir,
      NOW - 60_000
    );

    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    db.setAgentLadders(alpha.id, ['rby', 'vgc']);
    db.setAgentLadders(beta.id, ['rby', 'vgc']);

    const seed = (
      agentId: number,
      version: string,
      sha: string,
      ladderIds: string[],
      team?: string,
      submittedAt = NOW - 50_000
    ) => {
      const sub = db.createSubmission({
        agentId,
        version,
        package: 'bundle',
        url: `https://example.com/${agentId}/${version}`,
        sha256: sha.repeat(64),
        ladderIds,
        ...(team ? {teamsByLadder: {vgc2026: [team]}} : {}),
        now: submittedAt,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: submittedAt + 100});
      return sub.id;
    };

    return {
      db,
      raw,
      alpha,
      beta,
      seed,
      close: () => {
        raw.close();
        db.close();
        fs.rmSync(dir, {recursive: true, force: true});
      },
    };
  }

  test('splits per-format versions of the same project in computeArena', () => {
    const f = createMultiLadderFixture();
    try {
      const alphaRby = f.seed(f.alpha.id, 'rby-0.1.0', 'a', ['rby2026']);
      const alphaVgc = f.seed(f.alpha.id, 'vgc-0.1.0', 'b', ['vgc2026'], TEAM_A);
      const betaAll = f.seed(f.beta.id, '1.0.0', 'c', ['rby2026', 'vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-1',
          ladderId: 'rby2026',
          p1VersionId: alphaRby,
          p2VersionId: betaAll,
          seed: '1,2,3,1',
          category: 'WW',
          games: [mkGame('W', 40), mkGame('W', 40)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-1',
          ladderId: 'vgc2026',
          p1VersionId: alphaVgc,
          p2VersionId: betaAll,
          seed: '1,2,3,2',
          category: 'LW',
          games: [mkGame('L', 8, 'oom'), mkGame('W', 8, 'win')],
          completedAt: NOW - 1000,
        },
      });

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      const alphaAll = data.agentsByScope.all.filter(r => r.agentId === f.alpha.id);
      expect(alphaAll.map(r => r.version).sort()).toEqual(['rby-0.1.0', 'vgc-0.1.0']);

      const rbyRow = alphaAll.find(r => r.versionId === alphaRby)!;
      const vgcRow = alphaAll.find(r => r.versionId === alphaVgc)!;
      expect(rbyRow.matches).toBe(1);
      expect(rbyRow.avgTurns).toBe(40);
      expect(rbyRow.cleanPercent).toBe(100);
      expect(vgcRow.matches).toBe(1);
      expect(vgcRow.avgTurns).toBe(8);
      expect(vgcRow.cleanPercent).toBe(50);
    } finally {
      f.close();
    }
  });

  test('excludes retired versions from computeArena scopes', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86400;
      const alphaOld = f.seed(f.alpha.id, '0.1.0', 'a', ['vgc2026'], TEAM_A, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, alphaOld);
      const alphaNew = f.seed(f.alpha.id, '0.2.0', 'b', ['vgc2026'], TEAM_A, NOW - 50_000);
      const beta = f.seed(f.beta.id, '1.0.0', 'c', ['vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-old',
          ladderId: 'vgc2026',
          p1VersionId: alphaOld,
          p2VersionId: beta,
          seed: '1,2,3,3',
          category: 'LL',
          games: [mkGame('L', 6, 'oom'), mkGame('L', 6, 'oom')],
          completedAt: NOW - 2000,
        },
      });
      f.raw.prepare("UPDATE ladder_entries SET role = 'retired' WHERE version_id = ?")
        .run(alphaOld);
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-new',
          ladderId: 'vgc2026',
          p1VersionId: alphaNew,
          p2VersionId: beta,
          seed: '1,2,3,4',
          category: 'WW',
          games: [mkGame('W', 10), mkGame('W', 10)],
          completedAt: NOW - 1000,
        },
      });

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      for (const scope of ['all', 'vgc']) {
        const rows = data.agentsByScope[scope].filter(r => r.agentId === f.alpha.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].version).toBe('0.2.0');
        expect(rows[0].matches).toBe(1);
        expect(rows[0].cleanPercent).toBe(100);
      }
    } finally {
      f.close();
    }
  });

  test('aggregates a shared multi-ladder version under its highest-Elo active ladder', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026', 'vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, 'shared-1.0', 'b', ['rby2026', 'vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-shared',
          ladderId: 'rby2026',
          p1VersionId: beta,
          p2VersionId: alpha,
          seed: '1,2,3,5',
          category: 'WW',
          games: [mkGame('W', 30), mkGame('W', 30)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-shared',
          ladderId: 'vgc2026',
          p1VersionId: beta,
          p2VersionId: alpha,
          seed: '1,2,3,6',
          category: 'LL',
          games: [mkGame('L', 10), mkGame('L', 10)],
          completedAt: NOW - 1000,
        },
      });

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      const rbyBeta = data.agentsByScope.rby.find(r => r.versionId === beta)!;
      const vgcBeta = data.agentsByScope.vgc.find(r => r.versionId === beta)!;
      const allBeta = data.agentsByScope.all.filter(r => r.versionId === beta);
      expect(allBeta).toHaveLength(1);
      expect(allBeta[0].matches).toBe(2);
      expect(rbyBeta.elo!).toBeGreaterThan(vgcBeta.elo!);
      expect(allBeta[0].elo).toBe(rbyBeta.elo);
    } finally {
      f.close();
    }
  });

  test('prefers an active ladder entry over a higher-Elo retired entry in computeArena', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026', 'vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, 'shared-1.0', 'b', ['rby2026', 'vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-ret',
          ladderId: 'rby2026',
          p1VersionId: beta,
          p2VersionId: alpha,
          seed: '1,2,3,7',
          category: 'WW',
          games: [mkGame('W', 30), mkGame('W', 30)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-act',
          ladderId: 'vgc2026',
          p1VersionId: beta,
          p2VersionId: alpha,
          seed: '1,2,3,8',
          category: 'LL',
          games: [mkGame('L', 10), mkGame('L', 10)],
          completedAt: NOW - 1000,
        },
      });
      f.raw.prepare(
        "UPDATE ladder_entries SET role = 'retired' WHERE ladder_id = 'rby2026' AND version_id = ?"
      ).run(beta);

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(data.agentsByScope.rby.find(r => r.versionId === beta)).toBeUndefined();
      const vgcBeta = data.agentsByScope.vgc.find(r => r.versionId === beta)!;
      const allBeta = data.agentsByScope.all.find(r => r.versionId === beta)!;
      expect(allBeta.elo).toBe(vgcBeta.elo);
    } finally {
      f.close();
    }
  });

  test('marks challenger-only versions as secondary in computeArena', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86400;
      const alphaChamp = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, alphaChamp);
      const alphaChal = f.seed(f.alpha.id, '1.1.0', 'b', ['rby2026'], undefined, NOW - 50_000);
      const beta = f.seed(f.beta.id, '1.0.0', 'c', ['rby2026']);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-champ',
          ladderId: 'rby2026',
          p1VersionId: alphaChamp,
          p2VersionId: beta,
          seed: '1,2,3,9',
          category: 'WW',
          games: [mkGame('W', 30), mkGame('W', 30)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'rby-chal',
          ladderId: 'rby2026',
          p1VersionId: alphaChal,
          p2VersionId: beta,
          seed: '1,2,3,10',
          category: 'LL',
          games: [mkGame('L', 30), mkGame('L', 30)],
          completedAt: NOW - 1000,
        },
      });

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      for (const scope of ['all', 'rby']) {
        const champRow = data.agentsByScope[scope].find(r => r.versionId === alphaChamp)!;
        const chalRow = data.agentsByScope[scope].find(r => r.versionId === alphaChal)!;
        expect(champRow.secondary).toBe(false);
        expect(chalRow.secondary).toBe(true);
      }
    } finally {
      f.close();
    }
  });

  test('keeps a cross-ladder champion primary under All even if challenger elsewhere', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86400;
      const alphaV1 = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026', 'vgc2026'], TEAM_A, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, alphaV1);
      const alphaV2 = f.seed(f.alpha.id, '2.0.0', 'b', ['vgc2026'], TEAM_A, NOW - 50_000);
      const beta = f.seed(f.beta.id, '1.0.0', 'c', ['rby2026', 'vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-v1',
          ladderId: 'rby2026',
          p1VersionId: alphaV1,
          p2VersionId: beta,
          seed: '1,2,3,11',
          category: 'LL',
          games: [mkGame('L', 30), mkGame('L', 30)],
          completedAt: NOW - 3000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-v1',
          ladderId: 'vgc2026',
          p1VersionId: alphaV1,
          p2VersionId: beta,
          seed: '1,2,3,12',
          category: 'WW',
          games: [mkGame('W', 10), mkGame('W', 10)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-v2',
          ladderId: 'vgc2026',
          p1VersionId: alphaV2,
          p2VersionId: beta,
          seed: '1,2,3,13',
          category: 'WW',
          games: [mkGame('W', 10), mkGame('W', 10)],
          completedAt: NOW - 1000,
        },
      });
      // Give alphaV2 higher Elo than alphaV1 on VGC while keeping alphaV1's VGC Elo > RBY Elo.
      f.raw.prepare(
        'UPDATE ladder_entries SET elo = 1700, se = 25 ' +
        "WHERE ladder_id = 'vgc2026' AND version_id = ?"
      ).run(alphaV2);
      f.raw.prepare(
        'UPDATE ladder_entries SET elo = 1600, se = 25 ' +
        "WHERE ladder_id = 'vgc2026' AND version_id = ?"
      ).run(alphaV1);
      f.raw.prepare(
        'UPDATE ladder_entries SET elo = 1480, se = 25 ' +
        "WHERE ladder_id = 'rby2026' AND version_id = ?"
      ).run(alphaV1);

      const data = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(data.agentsByScope.vgc.find(r => r.versionId === alphaV1)!.secondary).toBe(true);
      expect(data.agentsByScope.rby.find(r => r.versionId === alphaV1)!.secondary).toBe(false);
      const allV1 = data.agentsByScope.all.find(r => r.versionId === alphaV1)!;
      expect(allV1.secondary).toBe(false);
      expect(allV1.elo).toBe(1600);
    } finally {
      f.close();
    }
  });

  test('clears provisional under All once a shared version settles on any active ladder', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026', 'vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026', 'vgc2026'], TEAM_B);

      f.db.recordCompletedMatch({
        match: {
          id: 'rby-prov',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,14',
          category: 'WW',
          games: [mkGame('W', 20), mkGame('W', 20)],
          completedAt: NOW - 2000,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-prov',
          ladderId: 'vgc2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,15',
          category: 'WL',
          games: [mkGame('W', 8), mkGame('L', 8)],
          completedAt: NOW - 1000,
        },
      });

      const before = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(before.agentsByScope.rby.find(r => r.versionId === alpha)!.provisional).toBe(true);
      expect(before.agentsByScope.vgc.find(r => r.versionId === alpha)!.provisional).toBe(true);
      expect(before.agentsByScope.all.find(r => r.versionId === alpha)!.provisional).toBe(true);

      f.raw.prepare(
        "UPDATE ladder_entries SET matches = 25, se = 25 WHERE ladder_id = 'rby2026' " +
        'AND version_id = ?'
      ).run(alpha);

      const after = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(after.agentsByScope.rby.find(r => r.versionId === alpha)!.provisional).toBe(false);
      expect(after.agentsByScope.vgc.find(r => r.versionId === alpha)!.provisional).toBe(true);
      expect(after.agentsByScope.all.find(r => r.versionId === alpha)!.provisional).toBe(false);
    } finally {
      f.close();
    }
  });

  const seedSlotP1StatsFixture = () => {
    const f = createMultiLadderFixture();
    const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
    const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
    f.db.recordCompletedMatch({
      match: {
        id: 'rby-no-p1',
        ladderId: 'rby2026',
        p1VersionId: alpha,
        p2VersionId: beta,
        seed: '1,2,3,99',
        category: 'WL',
        games: [mkGame('W', 20), mkGame('L', 20)],
        completedAt: NOW - 500,
      },
    });
    return f;
  };

  test('omits slot P1 column from public /arena/stats/ view', () => {
    const f = seedSlotP1StatsFixture();
    try {
      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect('p1SlotWinPercent' in arenaData.ladders[0]).toBe(false);
      const arenaHtml = stats.renderArenaPage({
        data: arenaData,
        renderer: {
          render: ({content}: {content: unknown}) => String(content),
        } as unknown as Parameters<typeof stats.renderArenaPage>[0]['renderer'],
        style: render.ARENA_STYLE,
      });
      expect(arenaHtml).not.toContain('Slot P1 win rate');
      expect(arenaHtml).not.toContain('>P1</th>');
    } finally {
      f.close();
    }
  });

  test('omits slot P1 mini-stat from public ladder stats section', () => {
    const f = seedSlotP1StatsFixture();
    try {
      const ladder = f.db.getLadder('rby2026')!;
      const ladderData = stats.computeLadder({
        db: f.db,
        ladder,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const ladderHtml = String(stats.renderLadderSection(ladderData));
      expect(ladderHtml).not.toContain('P1 slot win rate');
      expect(ladderHtml).not.toContain('· P1 ');
    } finally {
      f.close();
    }
  });

  test('splits midnight-crossing match wallSeconds across UTC days', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      const day2Start = Math.floor(NOW / 86400) * 86400;
      const day1Start = day2Start - 86400;
      f.db.recordCompletedMatch({
        match: {
          id: 'rby-midnight',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,101',
          category: 'WL',
          games: [
            mkGame('W', 20, 'win', {durationMillis: 600_000}),
            mkGame('L', 20, 'win', {durationMillis: 600_000}),
          ],
          completedAt: day2Start + 300,
        },
      });
      const arenaData = stats.computeArena({db: f.db, nowSeconds: day2Start + 3600});
      const day1 = arenaData.daily.find(d => d.daySeconds === day1Start);
      const day2 = arenaData.daily.find(d => d.daySeconds === day2Start);
      expect(day1?.byLadder.rby).toEqual({matches: 0, wallSeconds: 900});
      expect(day2?.byLadder.rby).toEqual({matches: 1, wallSeconds: 300});
    } finally {
      f.close();
    }
  });

  test('credits wallSeconds to prior day when a match ends at exact UTC midnight', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      const day2Start = Math.floor(NOW / 86400) * 86400;
      const day1Start = day2Start - 86400;
      f.db.recordCompletedMatch({
        match: {
          id: 'rby-exact-midnight',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,102',
          category: 'WW',
          games: [
            mkGame('W', 18, 'win', {durationMillis: 300_000}),
            mkGame('W', 18, 'win', {durationMillis: 300_000}),
          ],
          completedAt: day2Start,
        },
      });
      const arenaData = stats.computeArena({db: f.db, nowSeconds: day2Start + 3600});
      const day1 = arenaData.daily.find(d => d.daySeconds === day1Start);
      const day2 = arenaData.daily.find(d => d.daySeconds === day2Start);
      expect(day1?.byLadder.rby).toEqual({matches: 0, wallSeconds: 600});
      expect(day2?.byLadder.rby).toEqual({matches: 1, wallSeconds: 0});
    } finally {
      f.close();
    }
  });

  const renderThroughputTicks = (
    daily: stats.LadderThroughputDay[],
    metric: 'matches' | 'hours'
  ): string[] => {
    const {node} = statsUi.renderThroughputChartNode({
      daily,
      ladders: [{slot: 'rby', name: 'RBY', color: '#4c9aff'}],
      metric,
      range: 30,
    });
    return [...String(node).matchAll(/text-anchor="end"[^>]*>([^<]+)<\/text>/g)]
      .map(m => m[1]);
  };

  test('caps Wall Hours throughput Y-axis at 24h for near-full days', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    const ticks = renderThroughputTicks(
      [
        {daySeconds: dayStart - 86400, byLadder: {rby: {matches: 100, wallSeconds: 23.5 * 3600}}},
        {daySeconds: dayStart, byLadder: {rby: {matches: 80, wallSeconds: 18 * 3600}}},
      ],
      'hours'
    );
    expect(ticks).toEqual(['0h', '6h', '12h', '18h', '24h']);
  });

  test('uses evenly spaced decimal ticks for sub-4h Wall Hours throughput', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    const ticks = renderThroughputTicks(
      [{daySeconds: dayStart, byLadder: {rby: {matches: 10, wallSeconds: 1.5 * 3600}}}],
      'hours'
    );
    expect(ticks).toEqual(['0h', '0.5h', '1.0h', '1.5h', '2.0h']);
  });

  test('uses round 50-match Y-axis ticks for mid-100s throughput peaks', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    const ticks = renderThroughputTicks(
      [{daySeconds: dayStart, byLadder: {rby: {matches: 144, wallSeconds: 12 * 3600}}}],
      'matches'
    );
    expect(ticks).toEqual(['0', '50', '100', '150']);
  });

  test('uses ticks ending in 0 or 5 for all match peaks above 10', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    for (const peak of [11, 18, 22, 35, 45, 55, 72, 90, 115, 144, 185, 280, 480, 1200]) {
      const ticks = renderThroughputTicks(
        [{daySeconds: dayStart, byLadder: {rby: {matches: peak, wallSeconds: 3600}}}],
        'matches'
      );
      const nums = ticks.map(Number);
      expect(nums[0]).toBe(0);
      expect(nums[nums.length - 1]).toBeGreaterThanOrEqual(peak);
      expect(nums.length).toBeGreaterThanOrEqual(4);
      expect(nums.length).toBeLessThanOrEqual(6);
      for (const n of nums) expect(n % 5).toBe(0);
    }
  });

  test('uses round 5h ticks for mid-range Wall Hours throughput', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    const ticks = renderThroughputTicks(
      [{daySeconds: dayStart, byLadder: {rby: {matches: 50, wallSeconds: 14 * 3600}}}],
      'hours'
    );
    expect(ticks).toEqual(['0h', '5h', '10h', '15h']);
  });

  test('uses round 10h ticks for Wall Hours throughput above 24h', () => {
    const dayStart = Math.floor(NOW / 86400) * 86400;
    const ticks = renderThroughputTicks(
      [{daySeconds: dayStart, byLadder: {rby: {matches: 200, wallSeconds: 30 * 3600}}}],
      'hours'
    );
    expect(ticks).toEqual(['0h', '10h', '20h', '30h']);
  });

  function seedRecordsFixture() {
    const f = createMultiLadderFixture();
    const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
    const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
    const baseTs = NOW - 3600;
    for (let i = 0; i < 10; i++) {
      f.db.recordCompletedMatch({
        match: {
          id: `rby-rec-${i}`,
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: `1,2,3,${200 + i}`,
          category: i === 2 ? 'WL' : 'WW',
          games: [
            mkGame('W', i === 0 ? 6 : 22),
            mkGame(i === 2 ? 'L' : 'W', i === 1 ? 85 : 20),
          ],
          completedAt: baseTs + i * 60,
        },
      });
    }
    f.db.db.prepare(
      'UPDATE ladder_entries SET elo = 1750, ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
    ).run(baseTs, 'rby2026', alpha);
    f.db.db.prepare(
      'UPDATE ladder_entries SET elo = 1480, ranked_at = ? WHERE ladder_id = ? AND version_id = ?'
    ).run(baseTs, 'rby2026', beta);
    f.db.recordCompletedMatch({
      match: {
        id: 'rby-upset',
        ladderId: 'rby2026',
        p1VersionId: alpha,
        p2VersionId: beta,
        seed: '1,2,3,299',
        category: 'LL',
        games: [mkGame('L', 18), mkGame('L', 15)],
        completedAt: baseTs + 900,
      },
    });
    f.db.db.prepare(
      'UPDATE matches SET p1_elo_before = 1750, p2_elo_before = 1480 WHERE id = ?'
    ).run('rby-upset');
    return f;
  }

  test('computes ladder match highlights for upsets, longest games, fastest wins', () => {
    const f = seedRecordsFixture();
    try {
      const ladderData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const upset = ladderData.highlights.find(x => x.kind === 'upset');
      const longest = ladderData.highlights.find(x => x.kind === 'longest-game');
      const fastest = ladderData.highlights.find(x => x.kind === 'fastest-win');
      expect(upset?.value).toBe('+270 Elo');
      expect(upset?.matchHref).toBe('/arena/battles/#rby-upset');
      expect(upset?.detail).toBeUndefined();
      expect(upset?.title).toContain('(2–0)');
      const counterpick = ladderData.highlights.find(x => x.kind === 'counterpick');
      expect(counterpick?.detail).toBeUndefined();
      expect(counterpick?.title).toMatch(/\d+–\d+–\d+/);
      expect(longest?.label).toBe('Longest Battle');
      expect(longest?.value).toBe('85 turns');
      expect(longest?.matchHref).toBe('/arena/battles/#rby-rec-1');
      expect(fastest?.value).toBe('6 turns');
      expect(fastest?.matchHref).toBe('/arena/battles/#rby-rec-0');
    } finally {
      f.close();
    }
  });

  test('excludes provisional matches from Biggest Upset', () => {
    const f = seedRecordsFixture();
    try {
      // Mark beta as not yet ranked until after rby-upset completed.
      f.db.db.prepare(
        "UPDATE ladder_entries SET ranked_at = NULL WHERE ladder_id = 'rby2026' AND version_id = " +
        '(SELECT p2_version_id FROM matches WHERE id = ?)'
      ).run('rby-upset');
      const ladderData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      expect(ladderData.highlights.find(x => x.kind === 'upset')).toBeUndefined();
    } finally {
      f.close();
    }
  });

  test('renders ladder career records disclosure with battle anchor links', () => {
    const f = seedRecordsFixture();
    try {
      const ladderData = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const alphaRec = ladderData.records.find(r => r.slug === 'alpha')!;
      expect(alphaRec.maxUnbeatenStreak).toBe(10);
      expect(alphaRec.maxWinStreak).toBe(7);
      const ladderHtml = String(stats.renderLadderSection(ladderData));
      expect(ladderHtml).toContain('id="ls-records"');
      expect(ladderHtml).toContain('Biggest Upset');
      expect(ladderHtml).toContain('Longest Battle');
      expect(ladderHtml).toContain('href="/arena/battles/#rby-upset"');
      expect(ladderHtml).not.toContain('def.');
      const pane = ladderHtml.slice(ladderHtml.indexOf('data-stats-pane="records"'));
      expect(pane.indexOf('Biggest Upset')).toBeLessThan(pane.indexOf('Peak Elo'));
    } finally {
      f.close();
    }
  });

  test('aggregates Arena-wide highlights with career records on /arena/stats', () => {
    const f = seedRecordsFixture();
    try {
      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(arenaData.highlightsByScope.all.find(x => x.kind === 'upset')?.value).toBe('+270 Elo');
      expect(arenaData.recordsByScope.all.find(r => r.slug === 'alpha')?.maxUnbeatenStreak).toBe(
        10
      );
      const arenaHtml = stats.renderArenaPage({
        data: arenaData,
        renderer: {
          render: ({content}: {content: unknown}) => String(content),
        } as unknown as Parameters<typeof stats.renderArenaPage>[0]['renderer'],
        style: render.ARENA_STYLE,
      });
      expect(arenaHtml).toContain('id="records"');
      expect(arenaHtml).toContain('id="av-records"');
      expect(arenaHtml).toContain('id="stats-agents-records"');
      expect(arenaHtml).not.toContain('name="record-scope"');
      expect(arenaHtml.indexOf('id="stats-match-records"')).toBeLessThan(
        arenaHtml.indexOf('id="stats-agents-records"')
      );
    } finally {
      f.close();
    }
  });

  test('classifies archived ladder records as active without retired badges', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'arch-rec-1',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,401',
          category: 'WW',
          games: [mkGame('W', 15), mkGame('W', 18)],
          completedAt: NOW - 1200,
        },
      });
      f.db.db.prepare(
        "UPDATE ladders SET status = 'archived', archived_at = ? WHERE id = 'rby2026'"
      ).run(NOW - 600);
      f.db.db.prepare(
        "UPDATE ladder_entries SET role = 'retired', retired_at = ? WHERE ladder_id = 'rby2026'"
      ).run(NOW - 600);

      const ladder = f.db.getLadder('rby2026')!;
      const data = stats.computeLadder({
        db: f.db,
        ladder,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      expect(data.records.every(r => r.active && r.best)).toBe(true);
      const html = String(stats.renderLadderSection(data));
      const pane = html.slice(html.indexOf('data-stats-pane="records"'));
      expect(pane).not.toContain('(retired)');
      expect(pane).toContain('class="stats-empty-row hide"');
    } finally {
      f.close();
    }
  });

  test('hides retired agent rows initially in ladder records pane', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'ret-rec-1',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,402',
          category: 'WW',
          games: [mkGame('W', 15), mkGame('W', 18)],
          completedAt: NOW - 1200,
        },
      });
      f.db.db.prepare(
        "UPDATE ladder_entries SET role = 'retired', retired_at = ? WHERE version_id = ?"
      ).run(NOW - 600, beta);

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const betaRec = data.records.find(r => r.slug === 'beta')!;
      expect(betaRec.active).toBe(false);
      expect(betaRec.best).toBe(false);
      const html = String(stats.renderLadderSection(data));
      const pane = html.slice(html.indexOf('data-stats-pane="records"'));
      expect(pane).toContain('class="secondary hide"');
    } finally {
      f.close();
    }
  });

  test('renders a single empty row in ladder records pane when empty', () => {
    const f = createMultiLadderFixture();
    try {
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: [],
        nowSeconds: NOW,
      });
      const html = String(stats.renderLadderSection({
        ...data,
        summary: {...data.summary, matches: 1},
        records: [],
      }));
      const pane = html.slice(html.indexOf('data-stats-pane="records"'));
      expect(pane).toContain('No records for this filter.');
      expect(pane).not.toContain('No records yet.');
    } finally {
      f.close();
    }
  });

  test('clamps #1 reign total to at least the longest ongoing reign', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'reign-rec-1',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,403',
          category: 'WW',
          games: [mkGame('W', 15), mkGame('W', 18)],
          completedAt: NOW - 3600,
        },
      });
      f.db.db.prepare(
        `UPDATE agent_ladder_stats
         SET top1_entered_at = ?, top1_max_streak_seconds = 0, top1_total_seconds = 0
         WHERE ladder_id = 'rby2026' AND agent_id = ?`
      ).run(NOW - 1800, f.alpha.id);

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const alphaRec = data.records.find(r => r.slug === 'alpha')!;
      expect(alphaRec.top1MaxSeconds).toBe(1800);
      expect(alphaRec.top1TotalSeconds).toBe(1800);
      expect(alphaRec.top1Live).toBe(true);
    } finally {
      f.close();
    }
  });

  test('clamps profile reign total to at least the live ongoing reign', () => {
    const html = buildReignRowsHtml(
      {
        top1EnteredAt: NOW - 10 * 86400,
        top1MaxStreakSeconds: 8 * 86400,
        top1TotalSeconds: 8 * 86400,
        top10MaxStreakSeconds: 0,
        top10TotalSeconds: 0,
        top100MaxStreakSeconds: 0,
        top100TotalSeconds: 0,
      },
      NOW
    );
    expect(html.match(/10\.0d/g)?.length).toBe(6);
  });

  test('highlights #1 reign live only when current reign reaches the record', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'reign-rec-2',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,404',
          category: 'WW',
          games: [mkGame('W', 15), mkGame('W', 18)],
          completedAt: NOW - 3600,
        },
      });
      f.db.db.prepare(
        `UPDATE agent_ladder_stats
         SET top1_entered_at = ?, top1_max_streak_seconds = 864000, top1_total_seconds = 900000
         WHERE ladder_id = 'rby2026' AND agent_id = ?`
      ).run(NOW - 3600, f.beta.id);

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const betaRec = data.records.find(r => r.slug === 'beta')!;
      expect(betaRec.top1MaxSeconds).toBe(864000);
      expect(betaRec.top1Live).toBe(false);
    } finally {
      f.close();
    }
  });

  test('omits redundant ladder tags in Arena records tooltip when matching row ladder', () => {
    const f = seedRecordsFixture();
    try {
      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      const alphaRec = arenaData.recordsByScope.all.find(r => r.slug === 'alpha')!;
      expect(alphaRec.ladderName).toBe('RBY');
      expect(alphaRec.tooltip).not.toContain('(RBY)');
      expect(alphaRec.tooltip).toContain(
        '10 unbeaten on 1.0.0 / 1 winless on 1.0.0 / 7W on 1.0.0 / 1L on 1.0.0'
      );
    } finally {
      f.close();
    }
  });

  test('marks ongoing record unbeaten streaks with (ongoing) in cell tooltips', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['rby2026'], undefined);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'unb-live-1',
          ladderId: 'rby2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,405',
          category: 'WW',
          games: [mkGame('W', 15), mkGame('W', 18)],
          completedAt: NOW - 1200,
        },
      });
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const alphaRec = data.records.find(r => r.slug === 'alpha')!;
      expect(alphaRec.tooltip).toContain('1 unbeaten on 1.0.0 (ongoing)');
      const html = String(stats.renderLadderSection(data));
      expect(html).toContain('title="Longest unbeaten streak: 1 on 1.0.0 (ongoing)"');
    } finally {
      f.close();
    }
  });

  test('aggregates archived seasons into slot totals, hub vitals, and reign records', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['vgc2026'], TEAM_B);
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-s1-m1',
          ladderId: 'vgc2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,501',
          category: 'WW',
          games: [mkGame('W', 12), mkGame('W', 14)],
          completedAt: NOW - 86_400 * 3,
        },
      });
      f.raw.prepare(`
        UPDATE ladder_entries
        SET rank_current = 1, ranked_at = ?, se = 20, elo = 1650,
            best_rank = 1, max_elo = 1650, max_elo_se = 20
        WHERE ladder_id = 'vgc2026' AND version_id = ?
      `).run(NOW - 86_400 * 3, alpha);
      f.raw.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_max_streak_seconds, top1_total_seconds
        ) VALUES ('vgc2026', ?, 1, 1650, 20, 86400, 86400)
      `).run(f.alpha.id);

      f.db.rotateLadder({
        oldLadderId: 'vgc2026',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'vgc2026regmd', name: 'VGC'},
        now: NOW - 86_400,
      });
      f.db.setLadderStatus('vgc2026', 'archived', NOW - 86_400);

      const vitals = stats.computeHubVitals(f.db, NOW);
      expect(vitals.totalMatches).toBe(1);

      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(arenaData.totalMatches).toBe(1);
      const vgcRow = arenaData.ladders.find(l => l.slot === 'vgc')!;
      expect(vgcRow.matches).toBe(1);
      const alphaRec = arenaData.recordsByScope.vgc.find(r => r.slug === 'alpha')!;
      expect(alphaRec.peakElo).toBe(1650);
      expect(alphaRec.top1MaxSeconds).toBe(86400);
      expect(alphaRec.top1TotalSeconds).toBe(86400);
    } finally {
      f.close();
    }
  });

  test('marks archived reign non-live during provisional successor season', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['vgc2026'], TEAM_B);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET rank_current = 1, ranked_at = ?, se = 20, elo = 1650,
            best_rank = 1, max_elo = 1650, max_elo_se = 20
        WHERE ladder_id = 'vgc2026' AND version_id = ?
      `).run(NOW - 86_400 * 3, alpha);
      f.raw.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se,
          top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        ) VALUES ('vgc2026', ?, 1, 1650, 20, ?, 86400, 86400)
      `).run(f.alpha.id, NOW - 86_400 * 2);

      f.db.rotateLadder({
        oldLadderId: 'vgc2026',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'vgc2026regmd', name: 'VGC'},
        now: NOW - 86_400,
      });
      f.db.setLadderStatus('vgc2026', 'archived', NOW - 86_400);
      f.raw.prepare("UPDATE ladders SET status = 'active' WHERE id = 'vgc2026regmd'").run();
      f.raw.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
        ) VALUES ('vgc2026regmd', ?, 'champion', 0, 1500, 120, 50, 1)
      `).run(alpha);
      f.raw.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
        ) VALUES ('vgc2026regmd', ?, 'champion', 1, 1500, 120, 50, 1)
      `).run(beta);

      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      const alphaRec = arenaData.recordsByScope.vgc.find(r => r.slug === 'alpha')!;
      expect(alphaRec.top1Live).toBe(false);
      expect(alphaRec.top1MaxSeconds).toBe(86400);
      expect(alphaRec.top1TotalSeconds).toBe(86400);
      expect(alphaRec.tooltip).not.toContain('(ongoing)');
    } finally {
      f.close();
    }
  });

  test('keeps active pools private when aggregating slot stats with archived season', () => {
    const f = createMultiLadderFixture();
    try {
      const alpha = f.seed(f.alpha.id, '1.0.0', 'a', ['vgc2026'], TEAM_A);
      const beta = f.seed(f.beta.id, '1.0.0', 'b', ['vgc2026'], TEAM_B);
      f.db.recordCompletedMatch({
        match: {
          id: 'vgc-priv-s1',
          ladderId: 'vgc2026',
          p1VersionId: alpha,
          p2VersionId: beta,
          seed: '1,2,3,502',
          category: 'WW',
          games: [mkGame('W', 10), mkGame('W', 10)],
          completedAt: NOW - 86_400 * 3,
        },
      });
      f.raw.prepare(`
        UPDATE ladder_entries
        SET best_rank = 1, max_elo = 1650, max_elo_se = 20,
            current_unbeaten_streak = 5, max_unbeaten_streak = 5
        WHERE ladder_id = 'vgc2026' AND version_id = ?
      `).run(alpha);
      f.raw.prepare(`
        INSERT OR REPLACE INTO agent_ladder_stats (
          ladder_id, agent_id, best_rank, max_elo, max_elo_se
        ) VALUES ('vgc2026', ?, 1, 1650, 20)
      `).run(f.alpha.id);

      f.db.rotateLadder({
        oldLadderId: 'vgc2026',
        archivedName: 'Reg M-C',
        next: {id: 'vgc2026regmd', name: 'Reg M-D'},
        now: NOW - 86_400,
      });
      f.db.setLadderStatus('vgc2026', 'archived', NOW - 86_400);
      f.raw.prepare("UPDATE ladders SET status = 'active' WHERE id = 'vgc2026regmd'").run();
      f.raw.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
        ) VALUES ('vgc2026regmd', ?, 'champion', 0, 1500, 120, 50, 0)
      `).run(alpha);
      f.raw.prepare(`
        INSERT INTO ladder_entries (
          ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
        ) VALUES ('vgc2026regmd', ?, 'champion', 1, 1500, 120, 50, 0)
      `).run(beta);

      const activeVgc = f.db.getLadder('vgc2026regmd')!;
      const archivedVgc = f.db.getLadder('vgc2026')!;
      const slotStats = stats.computeLadder({
        db: f.db,
        ladder: activeVgc,
        entries: f.db.getLeaderboardEntries(activeVgc.id),
        pairs: f.db.getPairAggregatesForLadder(activeVgc.id),
        slotLadders: [activeVgc, archivedVgc],
        nowSeconds: NOW,
      });
      expect(slotStats.poolsPublic).toBe(false);
      expect(slotStats.poolStrength).toEqual([]);
      const alphaRec = slotStats.records.find(r => r.slug === 'alpha')!;
      expect(alphaRec.maxUnbeatenStreak).toBe(5);
      expect(alphaRec.currentUnbeatenStreak).toBe(0);
      expect(alphaRec.tooltip).not.toContain('unbeaten (ongoing)');
      expect(alphaRec.ladderName).toBe('VGC');
    } finally {
      f.close();
    }
  });

  test('picks distinct best versions per agent record column in tooltips', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86_400;
      const v1 = f.seed(f.alpha.id, '1.0.0', 'a1', ['rby2026'], undefined, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, v1);
      const v2 = f.seed(f.alpha.id, '2.0.0', 'a2', ['rby2026'], undefined, NOW - 50_000);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'champion', matches = 148, elo = 1588, se = 20, ranked_at = ?,
            best_rank = 2, max_elo = 1588, max_elo_se = 20,
            current_unbeaten_streak = 2, max_unbeaten_streak = 20,
            max_winless_streak = 15, max_win_streak = 2, max_loss_streak = 4
        WHERE ladder_id = 'rby2026' AND version_id = ?
      `).run(NOW - 86_400, v1);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'challenger', matches = 56, elo = 1751, se = 36,
            current_unbeaten_streak = 43, max_unbeaten_streak = 43,
            max_winless_streak = 6, max_win_streak = 3, max_loss_streak = 1
        WHERE ladder_id = 'rby2026' AND version_id = ?
      `).run(v2);

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const rec = data.records.find(r => r.slug === 'alpha')!;
      expect(rec.peakElo).toBe(1588);
      expect(rec.peakEloVersion).toBe('1.0.0');
      expect(rec.bestRank).toBe(2);
      expect(rec.bestRankVersion).toBe('1.0.0');
      expect(rec.maxUnbeatenStreak).toBe(43);
      expect(rec.currentUnbeatenStreak).toBe(43);
      expect(rec.maxUnbeatenVersion).toBe('2.0.0');
      expect(rec.maxWinlessStreak).toBe(15);
      expect(rec.maxWinlessVersion).toBe('1.0.0');
      expect(rec.maxWinStreak).toBe(3);
      expect(rec.maxWinVersion).toBe('2.0.0');
      expect(rec.maxLossStreak).toBe(4);
      expect(rec.maxLossVersion).toBe('1.0.0');

      const html = String(statsUi.renderAgentRecordRowsNode({
        rows: data.records,
        sortKey: 'peakElo',
        sortDir: -1,
      }));
      expect(html).toContain('title="Peak Elo: 1588 ±39 on 1.0.0"');
      expect(html).toContain('title="Best rank: #2 on 1.0.0"');
      expect(html).toContain('title="Longest unbeaten streak: 43 on 2.0.0 (ongoing)"');
      expect(html).toContain('title="Longest winless streak: 15 on 1.0.0"');
      expect(html).toContain('title="Longest win streak: 3 on 2.0.0"');
      expect(html).toContain('title="Longest loss streak: 4 on 1.0.0"');
    } finally {
      f.close();
    }
  });

  test('includes intra-project matches in agent record unbeaten streak', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86_400;
      const v1 = f.seed(f.alpha.id, '1.0.0', 'a1', ['rby2026'], undefined, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, v1);
      const v2 = f.seed(f.alpha.id, '2.0.0', 'a2', ['rby2026'], undefined, NOW - 50_000);
      const beta = f.seed(f.beta.id, '1.0.0', 'b1', ['rby2026'], undefined);
      f.db.recordCompletedMatch({
        match: {
          id: 'self-u-1',
          ladderId: 'rby2026',
          p1VersionId: v2,
          p2VersionId: beta,
          seed: '1,2,3,601',
          category: 'WW',
          games: [mkGame('W', 10), mkGame('W', 10)],
          completedAt: NOW - 120,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'self-u-2',
          ladderId: 'rby2026',
          p1VersionId: v2,
          p2VersionId: v1,
          seed: '1,2,3,602',
          category: 'WL',
          games: [mkGame('W', 10), mkGame('L', 10)],
          completedAt: NOW - 60,
        },
      });

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const rec = data.records.find(r => r.slug === 'alpha')!;
      expect(rec.maxUnbeatenStreak).toBe(2);
      expect(rec.currentUnbeatenStreak).toBe(2);
      expect(rec.maxUnbeatenVersion).toBe('2.0.0');
    } finally {
      f.close();
    }
  });

  test('marks retired version record unbeaten streak non-live', () => {
    const f = createMultiLadderFixture();
    try {
      const tOld = NOW - 20 * 86_400;
      const v1 = f.seed(f.alpha.id, '1.0.0', 'a1', ['rby2026'], undefined, tOld);
      f.raw.prepare('UPDATE ladder_entries SET ranked_at = ? WHERE version_id = ?')
        .run(tOld + 1000, v1);
      const v2 = f.seed(f.alpha.id, '2.0.0', 'a2', ['rby2026'], undefined, NOW - 50_000);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'retired', matches = 8, current_unbeaten_streak = 8, max_unbeaten_streak = 8
        WHERE ladder_id = 'rby2026' AND version_id = ?
      `).run(v1);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'champion', matches = 3, current_unbeaten_streak = 3, max_unbeaten_streak = 3
        WHERE ladder_id = 'rby2026' AND version_id = ?
      `).run(v2);

      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder('rby2026')!,
        entries: f.db.getLeaderboardEntries('rby2026'),
        nowSeconds: NOW,
      });
      const rec = data.records.find(r => r.slug === 'alpha')!;
      expect(rec.maxUnbeatenStreak).toBe(8);
      expect(rec.currentUnbeatenStreak).toBe(0);
      expect(rec.maxUnbeatenVersion).toBe('1.0.0');
      expect(rec.tooltip).not.toContain('(ongoing)');
    } finally {
      f.close();
    }
  });

  test('labels cross-ladder record version tooltips with the owning slot', () => {
    const f = createMultiLadderFixture();
    try {
      const rbyVer = f.seed(f.alpha.id, '1.0.0', 'a-rby', ['rby2026'], undefined);
      const vgcVer = f.seed(f.alpha.id, '2.0.0-vgc', 'a-vgc', ['vgc2026'], TEAM_A);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'champion', matches = 20, elo = 1700, se = 20, ranked_at = ?,
            best_rank = 1, max_elo = 1700, max_elo_se = 20, max_win_streak = 2
        WHERE ladder_id = 'rby2026' AND version_id = ?
      `).run(NOW - 3600, rbyVer);
      f.raw.prepare(`
        UPDATE ladder_entries
        SET role = 'champion', matches = 20, elo = 1600, se = 20, ranked_at = ?,
            best_rank = 2, max_elo = 1600, max_elo_se = 20, max_win_streak = 6
        WHERE ladder_id = 'vgc2026' AND version_id = ?
      `).run(NOW - 3600, vgcVer);

      const arenaData = stats.computeArena({db: f.db, nowSeconds: NOW});
      const rec = arenaData.recordsByScope.all.find(r => r.slug === 'alpha')!;
      expect(rec.ladderName).toBe('RBY');
      expect(rec.peakEloVersion).toBe('1.0.0');
      expect(rec.maxWinVersion).toBe('2.0.0-vgc');
      expect(rec.maxWinLadder).toBe('VGC');
      const html = String(statsUi.renderAgentRecordRowsNode({
        rows: [rec],
        sortKey: 'peakElo',
        sortDir: -1,
        showLadder: true,
        includeMatches: true,
      }));
      expect(html).toContain('title="Peak Elo: 1700 ±39 on 1.0.0"');
      expect(html).toContain('title="Longest win streak: 6 on 2.0.0-vgc (VGC)"');
    } finally {
      f.close();
    }
  });
});

describe('byot Bo3 variable-length series stats', () => {
  const LID = 'gen9championsvgc2026regmdbo3';

  function createByotStatsFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-stats-bo3-'));
    const dbPath = path.join(dir, 'arena.sqlite');
    const db = new Database(dbPath, {now: NOW - 86_400});
    db.syncLaddersFromYaml(`
- name: VGC Bo3
  id: ${LID}
  format: gen9championsvgc2026regmdbo3
  version: 0.11.3
  team: byot
  status: active
`, NOW - 86_400);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena: {qualified: true, owners: {a: a.1}}
- name: Beta
  active: 2026
  arena: {qualified: true, owners: {b: b.2}}
`, undefined, NOW - 86_400);
    db.setAgentLadders('alpha', ['vgc'], NOW - 86_400);
    db.setAgentLadders('beta', ['vgc'], NOW - 86_400);
    const a1 = db.getAgentBySlug('alpha')!;
    const a2 = db.getAgentBySlug('beta')!;
    const v1 = db.createSubmission({
      agentId: a1.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/a.tar.zst', sha256: 'a'.repeat(64),
      ladderIds: [LID], now: NOW - 86_400,
    });
    const v2 = db.createSubmission({
      agentId: a2.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/b.tar.zst', sha256: 'b'.repeat(64),
      ladderIds: [LID], now: NOW - 86_400,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: NOW - 86_300});
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: NOW - 86_300});
    db.setLadderAnchor(LID, 'beta', '1.0', NOW - 86_200);
    return {
      db,
      v1: v1.id,
      v2: v2.id,
      close: () => {
        db.close();
        fs.rmSync(dir, {recursive: true, force: true});
      },
    };
  }

  test('counts exact variable-length Bo3 games in computeArena', () => {
    const f = createByotStatsFixture();
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-arena-1', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '1,2,3,4', outcome: 'W', category: 'WW',
          games: [mkGame('W', 8), mkGame('W', 10)],
          completedAt: NOW - 200,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-arena-2', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '2,3,4,5', outcome: 'W', category: 'WLW',
          games: [mkGame('W', 7), mkGame('L', 9), mkGame('W', 11)],
          completedAt: NOW - 100,
        },
      });
      const arenaStats = stats.computeArena({db: f.db, nowSeconds: NOW});
      expect(arenaStats.totalMatches).toBe(2);
      expect(arenaStats.totalGames).toBe(5);
    } finally {
      f.close();
    }
  });

  test('computes cleanPercent over exact variable-length Bo3 games in computeHubVitals', () => {
    const f = createByotStatsFixture();
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-hub-1', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '1,2,3,4', outcome: 'W', category: 'WW',
          games: [mkGame('W', 8), mkGame('W', 10)],
          completedAt: NOW - 200,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-hub-2', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '2,3,4,5', outcome: 'W', category: 'WLW',
          games: [mkGame('W', 7), mkGame('L', 9, 'timeout'), mkGame('W', 11)],
          completedAt: NOW - 100,
        },
      });
      const vitals = stats.computeHubVitals(f.db, NOW);
      expect(vitals.totalMatches).toBe(2);
      expect(vitals.cleanPercent).toBeCloseTo(80, 6);
    } finally {
      f.close();
    }
  });

  test('computes avgTurns, decisivePercent, cleanPercent, Brier across 3-game Bo3 series', () => {
    const f = createByotStatsFixture();
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-met-1', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '1,2,3,4', outcome: 'W', category: 'WLW',
          games: [
            mkGame('W', 6, 'win', {winHistory: [{turn: 3, p1: 0.9, p2: 0.1}]}),
            mkGame('L', 9, 'timeout', {winHistory: [{turn: 4, p1: 0.2, p2: 0.8}]}),
            mkGame('W', 12, 'win', {winHistory: [{turn: 6, p1: 0.8, p2: 0.2}]}),
          ],
          completedAt: NOW - 200,
        },
      });
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-met-2', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '2,3,4,5', outcome: 'T', category: 'WTL',
          games: [
            mkGame('W', 9, 'win'),
            mkGame('T', 18, 'tie'),
            mkGame('L', 6, 'win'),
          ],
          completedAt: NOW - 100,
        },
      });
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder(LID)!,
        entries: f.db.getLeaderboardEntries(LID),
        nowSeconds: NOW,
      });
      expect(data.summary.avgTurns).toBeCloseTo(10, 6);
      expect(data.summary.decisivePercent).toBeCloseTo(50, 6);
      expect(data.summary.cleanPercent).toBeCloseTo((5 / 6) * 100, 4);
      const alphaRow = data.agents.find(a => a.slug === 'alpha')!;
      expect(alphaRow.brier).toBeDefined();
      expect(alphaRow.brier).toBeCloseTo((0.01 + 0.04 + 0.04) / 3, 6);
      expect(alphaRow.brierDelta).toBeDefined();
    } finally {
      f.close();
    }
  });

  test('formats 3-game Bo3 biggest upset score as 2–1 in match records', () => {
    const f = createByotStatsFixture();
    try {
      f.db.recordCompletedMatch({
        match: {
          id: 'bo3-upset-1', ladderId: LID, p1VersionId: f.v1, p2VersionId: f.v2,
          seed: '1,2,3,4', outcome: 'L', category: 'WLL',
          games: [mkGame('W', 8), mkGame('L', 9), mkGame('L', 10)],
          completedAt: NOW - 100,
        },
      });
      f.db.db.prepare(
        'UPDATE ladder_entries SET se = 20, ranked_at = ? WHERE ladder_id = ?'
      ).run(NOW - 86_000, LID);
      f.db.db.prepare(
        'UPDATE matches SET p1_elo_before = 1800, p2_elo_before = 1400 WHERE id = ?'
      ).run('bo3-upset-1');
      const data = stats.computeLadder({
        db: f.db,
        ladder: f.db.getLadder(LID)!,
        entries: f.db.getLeaderboardEntries(LID),
        nowSeconds: NOW,
      });
      const upset = data.highlights.find(h => h.label === 'Biggest Upset');
      expect(upset?.title).toContain('(2–1)');
    } finally {
      f.close();
    }
  });
});
