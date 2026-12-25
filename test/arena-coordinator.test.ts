import {execFileSync} from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as arenaIndex from '../arena';
import * as arbiter from '../arena/arbiter';
import * as archive from '../arena/archive';
import * as coordinator from '../arena/coordinator';
import * as arenaDb from '../arena/db';
import * as engine from '../arena/engine';
import * as packages from '../arena/packages';
import * as tournament from '../arena/tournament';
import * as serverArena from '../server/arena';
import * as sim from '../server/sim';
import * as serverTeams from '../server/teams';
import {root} from '../static/util';

import {
  OU_TEAM_ONE,
  OU_TEAM_TWO,
  TEAM_ONE,
  TEAM_TWO,
  createCoordBundleArchive,
  getArenaTestBins,
  linkOrCopyExecutable,
} from './arena-helpers';

describe('Coordinator', () => {
  let tmpDir: string;
  let defaultAgentScript: string;
  let utmLogFile: string;
  let bundleTar: string;
  let bundleSha: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-coord-'));
    ({defaultAgentScript} = getArenaTestBins({relay: false}));
    utmLogFile = path.join(tmpDir, 'v30-utm.log');
    ({bundleTar, bundleSha} = createCoordBundleArchive(tmpDir, defaultAgentScript, utmLogFile));
  }, 30_000);

  afterAll(async () => {
    await sim.closeAllWorkers();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  function createMockCoordHarness(
    prefix: string,
    opts?: {
      omitSmokeTeams?: boolean;
      failArchiveUploads?: number;
      recyclePodmanVm?: () =>
        Promise<coordinator.PodmanRecycleResult | void> | coordinator.PodmanRecycleResult | void;
    }
  ) {
    const reportedStatuses: serverArena.SubmissionStatusPayload[] = [];
    const completedMatches: serverArena.MatchCompletePayload[] = [];
    const heartbeats: serverArena.HeartbeatPayload[] = [];
    const alerts: serverArena.StaffAlertPayload[] = [];
    const uploadedArchives: Array<{ladderId: string; bytes: number}> = [];
    let getLadderTeamsCalls = 0;
    let remainingArchiveFailures = opts?.failArchiveUploads ?? 0;

    const mockClient = {
      getPendingSubmissions: () => Promise.resolve({
        ladders: opts?.omitSmokeTeams
          ? []
          : [{
            id: 'gen9customgame',
            slot: 'sv' as const,
            name: 'SV',
            format: 'gen9ou',
            team: 'harvested' as const,
            min: 2,
            status: 'active' as const,
            smokeTeams: [OU_TEAM_ONE, OU_TEAM_TWO] as [string, string],
          }],
        submissions: [
          {
            versionId: 30,
            agentId: 1,
            agentSlug: 'foul-play',
            agentName: 'Foul Play',
            version: '3.0.0',
            package: 'bundle' as const,
            url: `file://${bundleTar}`,
            sha256: bundleSha,
            ladders: ['gen9customgame'],
            tournaments: [],
            teamsByLadder: {},
          },
        ],
      }),
      reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
        reportedStatuses.push(payload);
        return Promise.resolve({
          ok: true as const,
          versionId: payload.versionId,
          smokeStatus: payload.smokeStatus,
          retiredByLadder: {},
        });
      },
      completeMatch: (payload: serverArena.MatchCompletePayload) => {
        completedMatches.push(payload);
        return Promise.resolve({ok: true as const, duplicate: false});
      },
      sendHeartbeat: (payload: serverArena.HeartbeatPayload) => {
        heartbeats.push(payload);
        return Promise.resolve({ok: true as const, updatedAt: 1000});
      },
      sendAlert: (payload: serverArena.StaffAlertPayload) => {
        alerts.push(payload);
        return Promise.resolve({ok: true as const});
      },
      getLadderTeams: () => {
        getLadderTeamsCalls++;
        return Promise.resolve({
          ladderId: 'gen9customgame',
          format: 'gen9customgame',
          count: 2,
          sha256: 'abc',
          teams: [TEAM_ONE, TEAM_TWO],
        });
      },
      uploadLadderArchive: (ladderId: string, bytes: Buffer) => {
        if (remainingArchiveFailures > 0) {
          remainingArchiveFailures--;
          return Promise.reject(new Error('HTTP 502 Bad Gateway'));
        }
        uploadedArchives.push({ladderId, bytes: bytes.length});
        return Promise.resolve({
          ok: true as const,
          ladderId,
          archiveHref: `/arena/ladders/${ladderId}/${ladderId}-logs.tar.zst`,
          bytes: bytes.length,
          sha256: '0'.repeat(64),
        });
      },
    } as unknown as serverArena.Client;

    const stateDb = new arenaDb.Database(':memory:');
    const rootDir = path.join(tmpDir, prefix);
    const dirs = packages.dirsForRoot(rootDir);
    const coord = new coordinator.Coordinator({
      client: mockClient,
      stateDb,
      rootDir,
      devMode: true,
      maxTurns: 1,
      recyclePodmanVm: opts?.recyclePodmanVm,
    });

    const ladderSnap: coordinator.LadderSnapshot = {
      id: 'gen9customgame',
      slot: 'sv',
      format: 'gen9customgame',
      team: 'harvested',
      status: 'active',
      min: 2,
      entries: [
        {
          versionId: 30,
          agentId: 1,
          agentSlug: 'foul-play',
          agentName: 'Foul Play',
          version: '3.0.0',
          elo: 1500,
          se: 350,
          matches: 0,
          role: 'challenger',
        },
        {
          versionId: 25,
          agentId: 2,
          agentSlug: 'pokechamp',
          agentName: 'PokeChamp',
          version: '1.0.0',
          elo: 1520,
          se: 35,
          matches: 25,
          rankedAt: 100,
          role: 'champion',
        },
      ],
      pairAggregates: [],
    };

    return {
      coord,
      stateDb,
      dirs,
      agentsDir: dirs.agents,
      archiveLogsDir: dirs.logs,
      ladderSnap,
      reportedStatuses,
      completedMatches,
      heartbeats,
      alerts,
      uploadedArchives,
      getLadderTeamsCalls: () => getLadderTeamsCalls,
    };
  }

  test('parsePrngSeed throws on malformed or out-of-range PRNG seeds', () => {
    expect(coordinator.parsePrngSeed('1, 2, 3, 4')).toBe('1,2,3,4');
    expect(() => coordinator.parsePrngSeed('bad-seed')).toThrow(/Invalid PRNG seed/);
    expect(() => coordinator.parsePrngSeed('1,2,3')).toThrow(/Invalid PRNG seed/);
    expect(() => coordinator.parsePrngSeed('1,2,3,70000')).toThrow(/Invalid PRNG seed/);
  });

  test('ingests pending bundle submissions through self-play diagnostic smoke test', async () => {
    const h = createMockCoordHarness('smoke');
    try {
      fs.writeFileSync(utmLogFile, '');
      const processed = await h.coord.processPendingSubmissions(
        new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
      );
      expect(processed).toBe(1);
      expect(h.getLadderTeamsCalls()).toBe(0);
      expect(h.heartbeats).toContainEqual({
        idle: true,
        smokeTesting: {slug: 'foul-play', name: 'Foul Play', versionId: 30},
        scheduler: {
          globalMatchCount: 0,
          lastMatchByLadder: {},
          hotVersionIds: [],
          unavailableVersionIds: [],
        },
      });
      expect(h.reportedStatuses).toHaveLength(1);
      expect(h.reportedStatuses[0].smokeStatus).toBe('staged');
      expect(h.reportedStatuses[0].diagnostics).toHaveLength(1);
      expect(h.reportedStatuses[0].diagnostics?.[0].battleLog).toContain('|turn|1');
      const receivedUtms = fs.readFileSync(utmLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(l => l.split('\t')[1]);
      expect(receivedUtms).toHaveLength(2);
      expect(receivedUtms[0]).not.toBe(receivedUtms[1]);
      expect(serverTeams.extractSpeciesIdsFromPacked(receivedUtms[0], 'gen9ou')).toHaveLength(6);
      expect(serverTeams.extractSpeciesIdsFromPacked(receivedUtms[1], 'gen9ou')).toHaveLength(6);
      // Passed builds stay staged on local SSD (not yet archived in `/Volumes/Archive`).
      expect(h.stateDb.getLocalAgent(30)?.residency).toBe('staged');
      expect(h.stateDb.getLocalAgent(30)?.target).toBe('foul-play-3.0.0-v30');
      expect(
        fs.existsSync(path.join(h.dirs.agents, 'foul-play-3.0.0-v30', 'run'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(h.dirs.cold, 'foul-play-3.0.0-v30.tar.zst'))
      ).toBe(false);

      // Once activated, syncActivatedAgents promotes & cold-archives locally without re-pulling.
      let artifactFetchCalls = 0;
      const archivedIds: number[] = [];
      (h.coord.client as unknown as {
        getActivatedArtifact: (id: number) => Promise<serverArena.ActivatedArtifact>;
        markArtifactArchived: (id: number) => Promise<{ok: true}>;
      }).getActivatedArtifact = () => {
        artifactFetchCalls++;
        return Promise.reject(new Error('should not re-fetch locally staged bundle'));
      };
      (h.coord.client as unknown as {
        markArtifactArchived: (id: number) => Promise<{ok: true}>;
      }).markArtifactArchived = id => {
        archivedIds.push(id);
        return Promise.resolve({ok: true});
      };
      expect(await h.coord.syncActivatedAgents([30])).toBe(1);
      expect(artifactFetchCalls).toBe(0);
      expect(h.stateDb.getLocalAgent(30)?.residency).toBe('hot');
      expect(
        fs.existsSync(path.join(h.dirs.cold, 'foul-play-3.0.0-v30.tar.zst'))
      ).toBe(true);
      expect(archivedIds).toEqual([30]);
    } finally {
      h.stateDb.close();
    }
  }, 15_000);

  test('aborts harvested smoke test without falling back to harvested ladder pools', async () => {
    const h = createMockCoordHarness('smoke-no-fallback', {omitSmokeTeams: true});
    try {
      await expect(
        h.coord.processPendingSubmissions(
          new Map([['gen9customgame', h.ladderSnap]])
        )
      ).rejects.toThrow(/missing sample team pool/);
      expect(h.getLadderTeamsCalls()).toBe(0);
      const emptyScheduler = {
        globalMatchCount: 0,
        lastMatchByLadder: {},
        hotVersionIds: [],
        unavailableVersionIds: [],
      };
      expect(h.heartbeats).toEqual([
        {
          idle: true,
          smokeTesting: {slug: 'foul-play', name: 'Foul Play', versionId: 30},
          scheduler: emptyScheduler,
        },
        {idle: true, scheduler: emptyScheduler},
      ]);
      expect(h.reportedStatuses).toHaveLength(0);
      expect(h.alerts).toHaveLength(1);
      expect(h.alerts[0].key).toBe('smoke-infra');
      expect(h.alerts[0].detail).toContain('missing sample team pool');
    } finally {
      h.stateDb.close();
    }
  });

  test('clears smokeTesting heartbeat when staging fails after smoke game completes', async () => {
    const h = createMockCoordHarness('smoke-stage-fail');
    h.stateDb.upsertLocalAgent = () => {
      throw new Error('simulated sqlite write failure');
    };
    try {
      await expect(
        h.coord.processPendingSubmissions(
          new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
        )
      ).rejects.toThrow(/simulated sqlite write failure/);
      const emptyScheduler = {
        globalMatchCount: 0,
        lastMatchByLadder: {},
        hotVersionIds: [],
        unavailableVersionIds: [],
      };
      expect(h.heartbeats).toEqual([
        {
          idle: true,
          smokeTesting: {slug: 'foul-play', name: 'Foul Play', versionId: 30},
          scheduler: emptyScheduler,
        },
        {idle: true, scheduler: emptyScheduler},
      ]);
    } finally {
      h.stateDb.close();
    }
  }, 15_000);

  test('clears smokeTesting heartbeat when submission status is queued to outbox', async () => {
    const h = createMockCoordHarness('smoke-outbox-clear');
    (h.coord.client as unknown as {
      reportSubmissionStatus: () => Promise<never>;
    }).reportSubmissionStatus = () => Promise.reject(new Error('network blip'));
    try {
      const processed = await h.coord.processPendingSubmissions(
        new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
      );
      expect(processed).toBe(1);
      expect(h.stateDb.listOutbox(5)).toHaveLength(1);
      expect(h.heartbeats).toEqual([
        {
          idle: true,
          smokeTesting: {slug: 'foul-play', name: 'Foul Play', versionId: 30},
          scheduler: {
            globalMatchCount: 0,
            lastMatchByLadder: {},
            hotVersionIds: [],
            unavailableVersionIds: [],
          },
        },
        {
          idle: true,
          scheduler: {
            globalMatchCount: 0,
            lastMatchByLadder: {},
            hotVersionIds: [],
            unavailableVersionIds: [30],
          },
        },
      ]);
    } finally {
      h.stateDb.close();
    }
  }, 15_000);

  test('publishes promoted hot residency in smokeTesting heartbeats', async () => {
    const h = createMockCoordHarness('smoke-scheduler-sync');
    try {
      const stagedDir = path.join(h.dirs.agents, 'miraclegpt-1.0.1-v72');
      fs.mkdirSync(stagedDir, {recursive: true});
      linkOrCopyExecutable(defaultAgentScript, path.join(stagedDir, 'run'));
      h.stateDb.upsertLocalAgent({
        versionId: 72,
        agentId: 3996,
        slug: 'miraclegpt',
        version: '1.0.1',
        mode: 'native',
        target: 'miraclegpt-1.0.1-v72',
        residency: 'staged',
        unpackedBytes: 1024,
      });
      expect(h.coord.getSchedulerSnapshot().unavailableVersionIds).toContain(72);

      expect(await h.coord.syncActivatedAgents([72])).toBe(1);
      await h.coord.processPendingSubmissions(
        new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
      );

      expect(h.heartbeats[0]).toEqual({
        idle: true,
        smokeTesting: {slug: 'foul-play', name: 'Foul Play', versionId: 30},
        scheduler: {
          globalMatchCount: 0,
          lastMatchByLadder: {},
          hotVersionIds: [72],
          unavailableVersionIds: [],
        },
      });
    } finally {
      h.stateDb.close();
    }
  }, 15_000);

  test('caps processPendingSubmissions to maxSubmissions (default 1) in FIFO order', async () => {
    const rootDir = path.join(tmpDir, 'smoke-cap');
    const stateDb = new arenaDb.Database(':memory:');
    const reported: number[] = [];
    let pendingCalls = 0;
    const queued = [31, 32, 33].map((versionId, idx) => ({
      versionId,
      agentId: idx + 1,
      agentSlug: `agent-${idx + 1}`,
      agentName: `Agent ${idx + 1}`,
      version: '1.0.0',
      package: 'bundle' as const,
      url: `file://${bundleTar}`,
      sha256: bundleSha,
      ladders: ['gen9customgame'],
      tournaments: [],
      teamsByLadder: {},
    }));
    const remaining = [...queued];
    const fakeClient = {
      getPendingSubmissions: () => {
        pendingCalls++;
        return Promise.resolve({ladders: [], submissions: [...remaining]});
      },
      reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
        reported.push(payload.versionId);
        const idx = remaining.findIndex(s => s.versionId === payload.versionId);
        if (idx >= 0) remaining.splice(idx, 1);
        return Promise.resolve({
          ok: true as const,
          versionId: payload.versionId,
          smokeStatus: payload.smokeStatus,
          retiredByLadder: {},
        });
      },
      sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
    } as unknown as serverArena.Client;
    const ladderSnap: coordinator.LadderSnapshot = {
      id: 'gen9customgame',
      slot: 'rand',
      format: 'gen9randombattle',
      team: 'random',
      status: 'active',
      min: 2,
      entries: [],
      pairAggregates: [],
    };
    const coord = new coordinator.Coordinator({
      client: fakeClient,
      stateDb,
      rootDir,
      devMode: true,
    });
    try {
      // Paused budget skips polling completely.
      expect(await coord.processPendingSubmissions(new Map([['gen9customgame', ladderSnap]]), 0))
        .toBe(0);
      expect(pendingCalls).toBe(0);

      // Default limit processes at most 1 pending submission per call in FIFO order.
      expect(await coord.processPendingSubmissions(new Map([['gen9customgame', ladderSnap]])))
        .toBe(1);
      expect(reported).toEqual([31]);

      // Explicit burst limit processes up to N pending submissions.
      expect(await coord.processPendingSubmissions(new Map([['gen9customgame', ladderSnap]]), 2))
        .toBe(2);
      expect(reported).toEqual([31, 32, 33]);
    } finally {
      stateDb.close();
    }
  });

  test('SmokeCadenceTracker enforces per-cycle limits, N-cycle intervals, or pauses', () => {
    const tracker = new coordinator.SmokeCadenceTracker();

    // Default 1 per 1 cycle runs every tick.
    expect(tracker.budgetForCycle()).toBe(1);
    tracker.recordCycle(1, true);
    expect(tracker.budgetForCycle()).toBe(1);

    // Throttled 1 every 3 cycles: smoke on cycle 1, skip cycles 2-3, smoke on cycle 4.
    const throttled = {maxPerCycle: 1, everyCycles: 3};
    const t2 = new coordinator.SmokeCadenceTracker();
    expect(t2.budgetForCycle(throttled)).toBe(1);
    t2.recordCycle(1, true); // cycle 1
    expect(t2.budgetForCycle(throttled)).toBe(0);
    t2.recordCycle(0, true); // cycle 2
    expect(t2.budgetForCycle(throttled)).toBe(0);
    t2.recordCycle(0, true); // cycle 3
    expect(t2.budgetForCycle(throttled)).toBe(1); // cycle 4

    // When queue was empty on an eligible cycle, next cycle remains immediately eligible.
    t2.recordCycle(0, true);
    expect(t2.budgetForCycle(throttled)).toBe(1);

    // When no ladder match is playable (e.g. pre-launch upcoming), do not delay smoke tests.
    t2.recordCycle(1, false);
    expect(t2.budgetForCycle(throttled)).toBe(1);

    // Paused cadence (0 per cycle) returns 0 even when idle.
    expect(t2.budgetForCycle({maxPerCycle: 0, everyCycles: 1})).toBe(0);

    // Burst cadence returns the dialed-up limit.
    expect(t2.budgetForCycle({maxPerCycle: 4, everyCycles: 1})).toBe(4);
  });

  test('does not floor ladder smoke-test maxPeakRam at 64 MiB', () => {
    const src = fs.readFileSync(root('arena', 'coordinator.ts'), 'utf8');
    expect(src).toContain('maxPeakRam: 0,');
    expect(src).not.toContain('maxPeakRam: 64,');
    const acc: engine.SmokeTelemetry = {maxInitMillis: 0, maxTurnMillis: 0, maxPeakRam: 0};
    engine.recordSmokeTelemetry(acc, {
      initMillis: 25,
      teamPreviewMillis: undefined,
      meanTurnMillis: 3,
      peakRam: 5,
    });
    expect(acc.maxPeakRam).toBe(5);
  });

  test('stages self-play diagnostic without requiring baseline agent', async () => {
    const h = createMockCoordHarness('selfplay-no-baseline', {});
    try {
      expect(
        await h.coord.processPendingSubmissions(
          new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
        )
      ).toBe(1);
      expect(h.reportedStatuses).toHaveLength(1);
      expect(h.reportedStatuses[0].smokeStatus).toBe('staged');
      expect(h.reportedStatuses[0].diagnostics?.[0].turns).toBeGreaterThanOrEqual(1);
    } finally {
      h.stateDb.close();
    }
  });

  function installLocalAgent(
    h: ReturnType<typeof createMockCoordHarness>,
    opts: {
      versionId: number;
      agentId: number;
      slug: string;
      version: string;
    }
  ): string {
    const target = `${opts.slug}-${opts.version}-v${opts.versionId}`;
    const dir = path.join(h.agentsDir, target);
    fs.mkdirSync(dir, {recursive: true});
    linkOrCopyExecutable(defaultAgentScript, path.join(dir, 'run'));
    h.stateDb.upsertLocalAgent({
      versionId: opts.versionId,
      agentId: opts.agentId,
      slug: opts.slug,
      version: opts.version,
      mode: 'native',
      target,
      residency: 'hot',
      unpackedBytes: 1024,
    });
    return target;
  }

  test('swaps seats plus teams across a 2-game mirror match', async () => {
    const h = createMockCoordHarness('mirror');
    const prevUtmLog = process.env.PKMN_TEST_UTM_LOG;
    process.env.PKMN_TEST_UTM_LOG = utmLogFile;
    try {
      installLocalAgent(h, {
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
      });
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      fs.writeFileSync(utmLogFile, '');
      const played = await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(played?.ladderId).toBe('gen9customgame');
      expect(h.completedMatches).toHaveLength(1);
      expect(h.completedMatches[0].match.seed).toMatch(/^sodium,[0-9a-f]{64}$/);
      expect(h.heartbeats.length).toBeGreaterThan(0);

      const v30UtmLines = fs.readFileSync(utmLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter(l => l.includes('foul-play-3.0.0-v30'))
        .map(l => l.split('\t')[1]);
      expect(v30UtmLines).toHaveLength(2);
      expect(v30UtmLines[0]).not.toBe(v30UtmLines[1]);

      const g1Beats = h.heartbeats.filter(
        hb => !('idle' in hb) && hb.game === 1
      ) as serverArena.LiveMatchInput[];
      const g2Beats = h.heartbeats.filter(
        hb => !('idle' in hb) && hb.game === 2
      ) as serverArena.LiveMatchInput[];
      expect(g1Beats.length).toBeGreaterThan(0);
      expect(g2Beats.length).toBeGreaterThan(0);
      expect(g1Beats[0].phase).toBe('init');
      expect(g2Beats[0].phase).toBe('init');
      const g1BattleBeats = g1Beats.filter(hb => hb.phase !== 'init');
      const g2BattleBeats = g2Beats.filter(hb => hb.phase !== 'init');
      expect(g1BattleBeats[0].viewer?.lines).toBeUndefined();
      expect(g1BattleBeats[0].viewer?.p1?.pokemon).toHaveLength(6);
      expect(g2BattleBeats[0].viewer?.lines).toBeUndefined();
      expect(g2BattleBeats[0].viewer?.p1?.pokemon).toHaveLength(6);
      expect(g2Beats[0].summaries?.[0]?.endReason).toBeDefined();
      expect(g2Beats[0].summaries?.[0]?.p1?.bankSeconds).toBeGreaterThanOrEqual(0);
      expect(g2Beats[0].summaries?.[0]?.p1?.initMillis).toBeGreaterThan(0);
      expect(g2Beats[0].summaries?.[0]?.p2?.bankSeconds).toBeGreaterThanOrEqual(0);
      expect(g2Beats[0].summaries?.[0]?.viewer).toBeUndefined();
      expect(g2Beats[0].summaries?.[0]?.p1?.pokemon).toHaveLength(6);
      expect(g2Beats[0].summaries?.[0]?.p2?.pokemon).toHaveLength(6);
      for (const mon of g2Beats[0].summaries?.[0]?.p1?.pokemon ?? []) {
        expect(Object.keys(mon).sort()).toEqual(['color', 'percent']);
      }
      expect(h.completedMatches[0].match.games[0].p1.pokemon).toHaveLength(6);
      expect(h.completedMatches[0].match.games[0].p2.pokemon).toHaveLength(6);
      expect(h.completedMatches[0].match.games[1].p1.pokemon).toHaveLength(6);
      expect(h.completedMatches[0].match.games[1].p2.pokemon).toHaveLength(6);
      for (const mon of h.completedMatches[0].match.games[0].p1.pokemon!) {
        expect(Object.keys(mon).sort()).toEqual(['color', 'percent']);
      }

      // Archived game logs are PS `.log.json` files with seed, teams, inputLog, and |ai| lines.
      const logsLadderDir = path.join(h.dirs.logs, 'gen9customgame');
      const dayDirs = fs.readdirSync(logsLadderDir).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
      expect(dayDirs).toHaveLength(1);
      const dayDir = path.join(logsLadderDir, dayDirs[0]);
      const logFiles = fs.readdirSync(dayDir).filter(f => f.endsWith('.log.json')).sort();
      expect(logFiles).toHaveLength(2);
      for (const lf of logFiles) {
        const parsed = JSON.parse(fs.readFileSync(path.join(dayDir, lf), 'utf8')) as {
          seed: string;
          p1team: unknown[];
          p2team: unknown[];
          inputLog: string[];
          log: string[];
          score: [number, number];
        };
        expect(parsed.seed).toBeTruthy();
        expect(parsed.p1team.length).toBeGreaterThan(0);
        expect(parsed.p2team.length).toBeGreaterThan(0);
        expect(parsed.inputLog.some(l => l.startsWith('>start '))).toBe(true);
        expect(parsed.inputLog.some(l => l.startsWith('>player p1 '))).toBe(true);
        expect(parsed.inputLog.some(l => l.startsWith('>p1 '))).toBe(true);
        expect(parsed.score).toHaveLength(2);
        const aiLines = parsed.log.filter(l => l.startsWith('|ai|'));
        expect(aiLines.length).toBeGreaterThan(0);
        expect(aiLines.some(l => l.includes('"wall":') && l.includes('"ram":'))).toBe(true);
      }
    } finally {
      if (prevUtmLog === undefined) delete process.env.PKMN_TEST_UTM_LOG;
      else process.env.PKMN_TEST_UTM_LOG = prevUtmLog;
      h.stateDb.close();
    }
  });

  test('sends swapped |utm| teams across a 2-game random ladder mirror match', async () => {
    const h = createMockCoordHarness('rand-mirror');
    const prevUtmLog = process.env.PKMN_TEST_UTM_LOG;
    process.env.PKMN_TEST_UTM_LOG = utmLogFile;
    try {
      const vNew1 = 101;
      const vNew2 = 102;
      installLocalAgent(h, {
        versionId: vNew1,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
      });
      installLocalAgent(h, {versionId: vNew2, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      const randSnap: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        id: 'gen9randombattle20261109',
        slot: 'rand',
        format: 'gen9randombattle',
        team: 'random',
        entries: [
          {...h.ladderSnap.entries[0], versionId: vNew1},
          {...h.ladderSnap.entries[1], versionId: vNew2},
        ],
      };
      fs.writeFileSync(utmLogFile, '');
      const played = await h.coord.playNextScheduledMatch([randSnap]);
      expect(played?.ladderId).toBe('gen9randombattle20261109');
      expect(h.completedMatches).toHaveLength(1);
      const utmLines = fs.readFileSync(utmLogFile, 'utf8').trim().split('\n').filter(Boolean);
      const p1UtmLines = utmLines
        .filter(l => l.includes(`foul-play-3.0.0-v${vNew1}`))
        .map(l => l.split('\t')[1]);
      const p2UtmLines = utmLines
        .filter(l => l.includes(`pokechamp-1.0.0-v${vNew2}`))
        .map(l => l.split('\t')[1]);
      expect(p1UtmLines).toHaveLength(2);
      expect(p1UtmLines[0]).not.toBe(p1UtmLines[1]);
      expect(p2UtmLines).toEqual([p1UtmLines[1], p1UtmLines[0]]);
      expect(serverTeams.extractSpeciesIdsFromPacked(p1UtmLines[0], 'gen9randombattle'))
        .toHaveLength(6);
      expect(serverTeams.extractSpeciesIdsFromPacked(p1UtmLines[1], 'gen9randombattle'))
        .toHaveLength(6);
    } finally {
      if (prevUtmLog === undefined) delete process.env.PKMN_TEST_UTM_LOG;
      else process.env.PKMN_TEST_UTM_LOG = prevUtmLog;
      h.stateDb.close();
    }
  });

  test('withholds |utm| from legacy versions in mixed random ladder mirror matches', async () => {
    const h = createMockCoordHarness('rand-mirror-legacy-cutoff');
    const prevUtmLog = process.env.PKMN_TEST_UTM_LOG;
    process.env.PKMN_TEST_UTM_LOG = utmLogFile;
    try {
      const vLegacy = 20;
      const vNew = 102;
      installLocalAgent(h, {
        versionId: vLegacy,
        agentId: 1,
        slug: 'foul-play',
        version: '2026-10-04',
      });
      installLocalAgent(h, {versionId: vNew, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      const randSnap: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        id: 'gen9randombattle20261109',
        slot: 'rand',
        format: 'gen9randombattle',
        team: 'random',
        entries: [
          {...h.ladderSnap.entries[0], versionId: vLegacy, version: '2026-10-04'},
          {...h.ladderSnap.entries[1], versionId: vNew},
        ],
      };
      fs.writeFileSync(utmLogFile, '');
      await h.coord.playNextScheduledMatch([randSnap]);
      const utmLines = fs.readFileSync(utmLogFile, 'utf8').trim().split('\n').filter(Boolean);
      const legacyLines = utmLines.filter(l => l.includes(`foul-play-2026-10-04-v${vLegacy}`));
      const newLines = utmLines
        .filter(l => l.includes(`pokechamp-1.0.0-v${vNew}`))
        .map(l => l.split('\t')[1]);
      expect(legacyLines).toEqual([]);
      expect(newLines).toHaveLength(2);
      expect(newLines[0]).not.toBe(newLines[1]);
    } finally {
      if (prevUtmLog === undefined) delete process.env.PKMN_TEST_UTM_LOG;
      else process.env.PKMN_TEST_UTM_LOG = prevUtmLog;
      h.stateDb.close();
    }
  });

  test('aborts in-progress checkpoints while resuming g1-complete Game 2 with telemetry',
    async () => {
      const h = createMockCoordHarness('recover');
      try {
        const v30Target = installLocalAgent(h, {
          versionId: 30,
          agentId: 1,
          slug: 'foul-play',
          version: '3.0.0',
        });
        const v25Target = installLocalAgent(h, {
          versionId: 25,
          agentId: 2,
          slug: 'pokechamp',
          version: '1.0.0',
        });

        h.stateDb.createMatchCheckpoint({
          id: 'gen9customgame-0000098',
          ladderId: 'gen9customgame',
          format: 'gen9customgame',
          teamMode: 'harvested',
          seed: '1,2,3,4',
          p1: {
            versionId: 30,
            agentId: 1,
            slug: 'foul-play',
            name: 'Foul Play',
            version: '3.0.0',
            mode: 'native',
            target: v30Target,
            teamPacked: TEAM_ONE,
          },
          p2: {
            versionId: 25,
            agentId: 2,
            slug: 'pokechamp',
            name: 'PokeChamp',
            version: '1.0.0',
            mode: 'native',
            target: v25Target,
            teamPacked: TEAM_TWO,
          },
          startedAt: 1000,
        });

        h.stateDb.createMatchCheckpoint({
          id: 'gen9customgame-0000099',
          ladderId: 'gen9customgame',
          format: 'gen9customgame',
          teamMode: 'harvested',
          seed: '1,2,3,4',
          p1: {
            versionId: 30,
            agentId: 1,
            slug: 'foul-play',
            name: 'Foul Play',
            version: '3.0.0',
            mode: 'native',
            target: v30Target,
            teamPacked: TEAM_ONE,
          },
          p2: {
            versionId: 25,
            agentId: 2,
            slug: 'pokechamp',
            name: 'PokeChamp',
            version: '1.0.0',
            mode: 'native',
            target: v25Target,
            teamPacked: TEAM_TWO,
          },
          startedAt: 1001,
        });
        h.stateDb.checkpointGame1Complete({
          id: 'gen9customgame-0000099',
          outcome: 'W',
          turns: 2,
          endReason: 'win',
          p1: {
            bankSeconds: 140,
            ram: 64,
            initMillis: 345,
            teamPreviewMillis: 812,
            turnMillis: 15,
            pokemon: [{percent: 75, color: 'green'}],
          },
          p2: {
            bankSeconds: 138,
            ram: 64,
            initMillis: 456,
            teamPreviewMillis: 923,
            turnMillis: 15,
            pokemon: [{percent: 0, color: 'fainted'}],
          },
          winHistory: [
            {turn: 1, p1: 0.54, p2: 0.46},
            {turn: 2, p1: 0.88, p2: 0.14},
          ],
        });

        const recovered = await h.coord.recoverIncompleteMatches();
        expect(recovered.aborted).toEqual(['gen9customgame-0000098']);
        expect(recovered.resumed).toEqual(['gen9customgame-0000099']);
        expect(h.completedMatches).toHaveLength(1);
        expect(h.completedMatches[0].match.games[0].p1.pokemon).toEqual([
          {percent: 75, color: 'green'},
        ]);
        expect(h.completedMatches[0].match.games[0].p2.pokemon).toEqual([
          {percent: 0, color: 'fainted'},
        ]);
        expect(h.completedMatches[0].match.games[0].winHistory).toEqual([
          {turn: 1, p1: 0.54, p2: 0.46},
          {turn: 2, p1: 0.88, p2: 0.14},
        ]);
        expect(h.completedMatches[0].match.games[0].p1.initMillis).toBe(345);
        expect(h.completedMatches[0].match.games[0].p1.teamPreviewMillis).toBe(812);
        expect(h.completedMatches[0].match.games[0].p2.initMillis).toBe(456);
        expect(h.completedMatches[0].match.games[0].p2.teamPreviewMillis).toBe(923);
        expect(h.heartbeats.length).toBeGreaterThan(0);
        expect(
          fs.existsSync(path.join(
            h.archiveLogsDir, 'gen9customgame', '1970-01', '1970-01-01.tar.zst'
          ))
        ).toBe(true);
        expect(h.stateDb.getMatchCheckpoint('gen9customgame-0000098')?.status).toBe('aborted');
        expect(h.stateDb.getMatchCheckpoint('gen9customgame-0000099')?.status).toBe('complete');
      } finally {
        h.stateDb.close();
      }
    });

  test('compressCompletedDays compresses past days into YYYY-MM/YYYY-MM-DD.tar.zst', () => {
    const h = createMockCoordHarness('compress-days');
    try {
      const pastDayDir = path.join(h.archiveLogsDir, 'gen1ou', '2026-11-18');
      const todayDir = path.join(h.archiveLogsDir, 'gen1ou', '2026-11-19');
      fs.mkdirSync(pastDayDir, {recursive: true});
      fs.mkdirSync(todayDir, {recursive: true});
      fs.writeFileSync(path.join(pastDayDir, 'gen1ou-0000001a.log.json'), '{"log":["|win|A"]}\n');
      fs.writeFileSync(path.join(todayDir, 'gen1ou-0000002a.log.json'), '{"log":["|win|B"]}\n');

      expect(h.coord.compressCompletedDays('gen1ou', '2026-11-19')).toBe(true);
      const dayArchive = path.join(h.archiveLogsDir, 'gen1ou', '2026-11', '2026-11-18.tar.zst');
      expect(fs.existsSync(dayArchive)).toBe(true);
      expect(fs.existsSync(pastDayDir)).toBe(false);
      expect(fs.existsSync(path.join(todayDir, 'gen1ou-0000002a.log.json'))).toBe(true);
      expect(archive.listTarZstEntries(dayArchive).map(e => ({
        name: e.name,
        text: e.data.toString('utf8'),
      }))).toEqual([
        {name: '2026-11-18/gen1ou-0000001a.log.json', text: '{"log":["|win|A"]}\n'},
      ]);
    } finally {
      h.stateDb.close();
    }
  });

  test('publishLadderArchive stream-merges monthly and daily .tar.zst into one flat .tar.zst',
    async () => {
      const h = createMockCoordHarness('merge-flat-zst');
      try {
        let uploadedBytes: Uint8Array | undefined;
        h.coord = new coordinator.Coordinator({
          client: {
            uploadLadderArchive: (_id: string, bytes: Uint8Array) => {
              uploadedBytes = bytes;
              return Promise.resolve({
                ok: true,
                ladderId: _id,
                archiveHref: '',
                bytes: bytes.length,
                sha256: '',
              });
            },
          } as unknown as serverArena.Client,
          stateDb: h.stateDb,
          rootDir: path.dirname(h.dirs.logs),
          devMode: true,
        });

        const ladderDir = path.join(h.archiveLogsDir, 'gen9rand');
        const octDay1 = path.join(ladderDir, '2026-10-30');
        const octDay2 = path.join(ladderDir, '2026-10-31');
        const novDay1 = path.join(ladderDir, '2026-11-01');
        fs.mkdirSync(octDay1, {recursive: true});
        fs.mkdirSync(octDay2, {recursive: true});
        fs.mkdirSync(novDay1, {recursive: true});
        fs.writeFileSync(path.join(octDay1, 'm1a.log.json'), '{"log":["|win|Oct1"]}\n');
        fs.writeFileSync(path.join(octDay2, 'm2a.log.json'), '{"log":["|win|Oct2"]}\n');
        fs.writeFileSync(path.join(novDay1, 'm3a.log.json'), '{"log":["|win|Nov1"]}\n');

        // Pack October days and roll them into a monthly 2026-10.tar.zst archive.
        expect(h.coord.compressCompletedDays('gen9rand', '2026-11-02')).toBe(true);
        const octMonthArchive = path.join(ladderDir, '2026-10.tar.zst');
        const octInputs = [
          path.join(ladderDir, '2026-10', '2026-10-30.tar.zst'),
          path.join(ladderDir, '2026-10', '2026-10-31.tar.zst'),
        ];
        expect(await archive.mergeTarZst(octInputs, octMonthArchive, {preset: 'fast'})).toBe(2);
        fs.rmSync(path.join(ladderDir, '2026-10'), {recursive: true, force: true});

        // Publish combines rolled-up 2026-10.tar.zst + current-month 2026-11/2026-11-01.tar.zst.
        expect(await h.coord.publishLadderArchive('gen9rand', '2026-11-02')).toBe(true);
        const published = path.join(ladderDir, 'gen9rand-logs.tar.zst');
        expect(fs.existsSync(published)).toBe(true);
        expect(uploadedBytes).toEqual(fs.readFileSync(published));

        // Verify flat entries in-process AND via system `tar -tf`.
        expect(archive.listTarZstEntries(published).map(e => ({
          name: e.name,
          text: e.data.toString('utf8'),
        }))).toEqual([
          {name: '2026-10-30/m1a.log.json', text: '{"log":["|win|Oct1"]}\n'},
          {name: '2026-10-31/m2a.log.json', text: '{"log":["|win|Oct2"]}\n'},
          {name: '2026-11-01/m3a.log.json', text: '{"log":["|win|Nov1"]}\n'},
        ]);
        const tarList = execFileSync('tar', ['-tf', published], {encoding: 'utf8'})
          .trim()
          .split('\n');
        expect(tarList).toEqual([
          '2026-10-30/m1a.log.json',
          '2026-10-31/m2a.log.json',
          '2026-11-01/m3a.log.json',
        ]);
      } finally {
        h.stateDb.close();
      }
    });

  test('verifyTarZst rejects corrupted zstd frames', async () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'bad-zst-'));
    const logDir = path.join(dir, '2026-11-01');
    fs.mkdirSync(logDir, {recursive: true});
    fs.writeFileSync(path.join(logDir, 'm1a.log.json'), '{"log":["|start","|win|A"]}\n');
    const out = path.join(dir, '2026-11-01.tar.zst');
    archive.packDirectoryLogs(logDir, out, {prefix: '2026-11-01', preset: 'fast'});
    await expect(archive.verifyTarZst(out)).resolves.toBeUndefined();

    const buf = fs.readFileSync(out);
    buf[buf.length - 1] ^= 0xff;
    fs.writeFileSync(out, buf);
    await expect(archive.verifyTarZst(out)).rejects.toThrow();
  });

  test('mergeTarZst rejects cleanly on unwritable output directory', async () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'bad-out-'));
    const logDir = path.join(dir, '2026-11-01');
    const roDir = path.join(dir, 'readonly');
    fs.mkdirSync(logDir, {recursive: true});
    fs.mkdirSync(roDir, {recursive: true});
    fs.writeFileSync(path.join(logDir, 'm1a.log.json'), '|start\n|win|A\n'.repeat(2048));
    const src = path.join(dir, '2026-11-01.tar.zst');
    archive.packDirectoryLogs(logDir, src, {prefix: '2026-11-01', preset: 'fast'});

    fs.chmodSync(roDir, 0o500);
    try {
      await expect(
        archive.mergeTarZst([src], path.join(roDir, 'merged.tar.zst'), {preset: 'fast'})
      ).rejects.toThrow();
    } finally {
      fs.chmodSync(roDir, 0o700);
    }
  });

  test('mergeTarZst streams rolling archives past 32 MiB without premature EOF', async () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'large-rolling-'));
    // Unaligned >32 MiB tar stream crosses libzstd's MT job boundary at level 12 + LDM.
    const line =
      '{"turn":1,"p1":"Pikachu","p2":"Charizard","move":"Thunderbolt","hp":"100/100"}\n';
    const payload = Buffer.from(
      line.repeat(Math.ceil((17 * 1024 * 1024) / line.length))
    ).subarray(0, 17 * 1024 * 1024 + 123);
    const in1 = path.join(dir, '2026-12-01.tar.zst');
    const in2 = path.join(dir, '2026-12-02.tar.zst');
    const out = path.join(dir, 'merged.tar.zst');
    archive.packTarEntries(
      [{name: '2026-12-01/m1a.log.json', data: payload, mtimeSeconds: 1700000000}],
      in1,
      {preset: 'fast'}
    );
    archive.packTarEntries(
      [{name: '2026-12-02/m2a.log.json', data: payload, mtimeSeconds: 1700000000}],
      in2,
      {preset: 'fast'}
    );

    expect(await archive.mergeTarZst([in1, in2], out, {preset: 'rolling'})).toBe(2);
    expect(await archive.verifyTarZstEntries(out)).toEqual({
      entries: 2,
      logEntries: 2,
      uncompressedBytes: payload.length * 2,
    });
  });

  test('retains 401 outbox items while skipping unregistered local agents', async () => {
    const stateDb = new arenaDb.Database(':memory:');
    try {
      const fakeClient = {
        completeMatch: () =>
          Promise.reject(
            Object.assign(new Error('Unauthorized (401): tunnel flap'), {status: 401})
          ),
      } as unknown as serverArena.Client;
      const coord = new coordinator.Coordinator({
        client: fakeClient,
        stateDb,
        devMode: true,
      });
      stateDb.enqueueOutbox(
        'match-complete',
        {match: {id: 'm1'}} as unknown as serverArena.MatchCompletePayload
      );
      const flushed = await coord.flushOutbox();
      expect(flushed).toBe(0);
      const queued = stateDb.listOutbox();
      expect(queued).toHaveLength(1);
      expect(queued[0].attempts).toBe(1);
      expect(queued[0].lastError).toContain('401');

      // Unregistered local agents are skipped rather than throwing in playNextScheduledMatch
      const scheduled = await coord.playNextScheduledMatch([{
        id: 'gen9ou',
        slot: 'ou',
        format: 'gen9ou',
        team: 'harvested',
        status: 'active',
        min: 2,
        entries: [
          {
            versionId: 901,
            agentId: 1,
            agentSlug: 'missing-a',
            agentName: 'Missing A',
            version: '1.0.0',
            elo: 1500,
            se: 350,
            matches: 0,
            role: 'challenger',
          },
          {
            versionId: 902,
            agentId: 2,
            agentSlug: 'missing-b',
            agentName: 'Missing B',
            version: '1.0.0',
            elo: 1500,
            se: 350,
            matches: 0,
            role: 'challenger',
          },
        ],
        pairAggregates: [],
      }]);
      expect(scheduled).toBeUndefined();
    } finally {
      stateDb.close();
    }
  });

  test('requestDrain halts new coordinator scheduling while still flushing outbox', async () => {
    const stateDb = new arenaDb.Database(':memory:');
    try {
      let submittedCount = 0;
      const fakeClient = {
        getPendingSubmissions: () => Promise.resolve({ladders: [], submissions: []}),
        reportSubmissionStatus: () => {
          submittedCount++;
          return Promise.resolve();
        },
        completeMatch: () => Promise.resolve({ok: true, duplicate: false}),
        sendHeartbeat: () => Promise.resolve(undefined),
      } as unknown as serverArena.Client;

      stateDb.enqueueOutbox('submission-status', {versionId: 1, smokeStatus: 'passed'});
      const coord = new coordinator.Coordinator({
        client: fakeClient,
        stateDb,
        devMode: true,
      });

      expect(coord.isDraining()).toBe(false);
      coord.requestDrain();
      expect(coord.isDraining()).toBe(true);

      const processed = await coord.processPendingSubmissions();
      expect(processed).toBe(0);

      const scheduled = await coord.playNextScheduledMatch([]);
      expect(scheduled).toBeUndefined();
      expect(submittedCount).toBe(1);
      expect(stateDb.listOutbox()).toHaveLength(0);
    } finally {
      stateDb.close();
    }
  });

  test('persists auto-quarantine fault counters across coordinator restarts', async () => {
    const h = createMockCoordHarness('fault-restart');
    try {
      const v30Dir = path.join(h.agentsDir, 'foul-play-3.0.0-v30');
      const v25Dir = path.join(h.agentsDir, 'pokechamp-1.0.0-v25');
      fs.mkdirSync(v30Dir, {recursive: true});
      fs.mkdirSync(v25Dir, {recursive: true});
      fs.writeFileSync(path.join(v30Dir, 'run'), '#!/usr/bin/env node\nprocess.exit(1);\n', {
        mode: 0o755,
      });
      linkOrCopyExecutable(defaultAgentScript, path.join(v25Dir, 'run'));
      h.stateDb.upsertLocalAgent({
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
        mode: 'native',
        target: 'foul-play-3.0.0-v30',
        residency: 'hot',
        unpackedBytes: 1024,
      });
      h.stateDb.upsertLocalAgent({
        versionId: 25,
        agentId: 2,
        slug: 'pokechamp',
        version: '1.0.0',
        mode: 'native',
        target: 'pokechamp-1.0.0-v25',
        residency: 'hot',
        unpackedBytes: 1024,
      });
      // Seed 8 prior consecutive faults persisted before a daemon restart.
      for (let i = 0; i < 8; i++) {
        h.stateDb.recordAgentGameResult(30, true, 1_760_000_000 + i);
      }

      // Instantiate a brand-new Coordinator sharing stateDb (simulating restart/deploy).
      const restartedCoord = new coordinator.Coordinator({
        client: h.coord.client,
        stateDb: h.stateDb,
        rootDir: path.dirname(h.dirs.agents),
        devMode: true,
        maxTurns: 2,
      });
      const played = await restartedCoord.playNextScheduledMatch([h.ladderSnap]);
      expect(played).toBeDefined();

      // Games 9 and 10 both crash -> hits 10 consecutive faults -> auto-quarantined!
      const quarantineReport = h.reportedStatuses.find(
        s => s.versionId === 30 && s.smokeStatus === 'quarantined'
      );
      expect(quarantineReport).toBeDefined();
      expect(quarantineReport?.smokeError).toContain('10/10 faults');
    } finally {
      h.stateDb.close();
    }
  });

  test('resets persisted fault counters after admin unquarantine', async () => {
    const h = createMockCoordHarness('unquarantine-reset');
    try {
      const v30Dir = path.join(h.agentsDir, 'foul-play-3.0.0-v30');
      fs.mkdirSync(v30Dir, {recursive: true});
      linkOrCopyExecutable(defaultAgentScript, path.join(v30Dir, 'run'));
      h.stateDb.upsertLocalAgent({
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
        mode: 'native',
        target: 'foul-play-3.0.0-v30',
        residency: 'hot',
        unpackedBytes: 1024,
      });
      for (let i = 0; i < 10; i++) {
        h.stateDb.recordAgentGameResult(30, true, 1_760_000_000 + i);
      }
      expect(h.stateDb.getLocalAgent(30)?.consecutiveFaults).toBe(10);

      // First poll observes version 30 in server's quarantinedVersionIds (while absent from
      // leaderboard entries, matching GET /api/arena/ladders).
      const snapWithoutV30: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        entries: h.ladderSnap.entries.filter(e => e.versionId !== 30),
      };
      await h.coord.playNextScheduledMatch([snapWithoutV30], [30]);
      expect(h.stateDb.getLocalAgent(30)?.consecutiveFaults).toBe(10);

      // Admin runs `pkmn unquarantine`: version 30 leaves quarantinedVersionIds and reappears
      // as active (with only 1 local agent installed, no match runs, but faults reset).
      await h.coord.playNextScheduledMatch([h.ladderSnap], []);
      const after = h.stateDb.getLocalAgent(30)!;
      expect(after.totalGames).toBe(0);
      expect(after.totalFaults).toBe(0);
      expect(after.consecutiveFaults).toBe(0);
    } finally {
      h.stateDb.close();
    }
  });

  test('recoverIncompleteMatches resumes Game 2 on persisted custom sim version', async () => {
    const customVer = '0.99.3-resume';
    const customSimDir = root('sim', customVer);
    const simPkgDir = path.join(customSimDir, 'node_modules', '@pkmn', 'sim');
    fs.mkdirSync(simPkgDir, {recursive: true});
    fs.writeFileSync(path.join(customSimDir, 'package.json'), JSON.stringify({name: 'sim-res'}));
    fs.writeFileSync(
      path.join(simPkgDir, 'package.json'),
      JSON.stringify({name: '@pkmn/sim', version: customVer, main: 'index.js'})
    );
    const rootSimEntry = JSON.stringify(root('node_modules', '@pkmn', 'sim'));
    fs.writeFileSync(
      path.join(simPkgDir, 'index.js'),
      [
        `const realSim = require(${rootSimEntry});`,
        "realSim.Dex.formats.extend([{name: '[Gen 9] Resume Custom', mod: 'gen9', " +
          "ruleset: ['Cancel Mod']}]);",
        'module.exports = realSim;',
      ].join('\n')
    );

    const h = createMockCoordHarness('recover-version');
    try {
      const v30Target = installLocalAgent(h, {
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
      });
      const v25Target = installLocalAgent(h, {
        versionId: 25,
        agentId: 2,
        slug: 'pokechamp',
        version: '1.0.0',
      });

      h.stateDb.createMatchCheckpoint({
        id: 'gen9resumecustom-0000001',
        ladderId: 'gen9resumecustom20261109',
        format: 'gen9resumecustom',
        version: customVer,
        teamMode: 'harvested',
        seed: '1,2,3,4',
        p1: {
          versionId: 30,
          agentId: 1,
          slug: 'foul-play',
          name: 'Foul Play',
          version: '3.0.0',
          mode: 'native',
          target: v30Target,
          teamPacked: TEAM_ONE,
        },
        p2: {
          versionId: 25,
          agentId: 2,
          slug: 'pokechamp',
          name: 'PokeChamp',
          version: '1.0.0',
          mode: 'native',
          target: v25Target,
          teamPacked: TEAM_TWO,
        },
        startedAt: 1000,
      });
      h.stateDb.checkpointGame1Complete({
        id: 'gen9resumecustom-0000001',
        outcome: 'W',
        turns: 2,
        endReason: 'win',
        p1: {bankSeconds: 140, ram: 200, turnMillis: 50},
        p2: {bankSeconds: 140, ram: 200, turnMillis: 50},
      });

      // Fresh Coordinator with empty versionByLadderId must resume Game 2 using cp.version.
      const freshCoord = new coordinator.Coordinator({
        client: h.coord.client,
        stateDb: h.stateDb,
        rootDir: path.dirname(h.dirs.agents),
        devMode: true,
        maxTurns: 2,
      });
      const rec = await freshCoord.recoverIncompleteMatches();
      expect(rec).toEqual({aborted: [], resumed: ['gen9resumecustom-0000001']});
      expect(h.completedMatches).toHaveLength(1);
    } finally {
      h.stateDb.close();
      await sim.closeWorker(customVer);
      fs.rmSync(customSimDir, {recursive: true, force: true});
    }
  });

  test('completeGameWithRetry strips logs on 413 Payload Too Large', async () => {
    const received: serverArena.TournamentGameCompletePayload[] = [];
    const fakeClient = {
      completeTournamentGame: (
        _id: string,
        payload: serverArena.TournamentGameCompletePayload
      ) => {
        received.push(payload);
        if (payload.logs !== undefined) {
          return Promise.reject(Object.assign(new Error('Payload Too Large'), {status: 413}));
        }
        return Promise.resolve({ok: true, duplicate: false, completedGames: 1});
      },
    } as unknown as serverArena.Client;
    const tourCoord = new tournament.Coordinator({
      client: fakeClient,
    });
    const res = await tourCoord.completeGameWithRetry('1', {
      game: {
        id: 'tour1-g0001',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: 1,
        outcome: 'W',
        p1: {versionId: 1},
        p2: {versionId: 2},
        games: [{
          gameNumber: 1,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 5,
          endReason: 'win',
          p1: {bankSeconds: 140, meanTurnMillis: 100, peakRam: 128},
          p2: {bankSeconds: 140, meanTurnMillis: 100, peakRam: 128},
        }],
        completedAt: 1_760_000_000,
      },
      logs: ['|turn|1\n'],
    });
    expect(res.ok).toBe(true);
    expect(received).toHaveLength(2);
    expect(received[0].logs).toEqual(['|turn|1\n']);
    expect(received[1].logs).toBeUndefined();
  });

  test('completeTournamentWithRetry retries transient broadcast errors', async () => {
    let attempts = 0;
    const fakeClient = {
      sendTournamentBroadcast: () => {
        attempts++;
        if (attempts < 2) {
          return Promise.reject(Object.assign(new Error('Bad Gateway'), {status: 502}));
        }
        return Promise.resolve({ok: true});
      },
    } as unknown as serverArena.Client;
    const tourCoord = new tournament.Coordinator({
      client: fakeClient,
    });
    await tourCoord.completeTournamentWithRetry('1');
    expect(attempts).toBe(2);
  });

  test('completeTournamentWithRetry alerts on persistent completion failure', async () => {
    const alerts: Array<{key: string; message: string}> = [];
    const fakeClient = {
      sendTournamentBroadcast: () =>
        Promise.reject(Object.assign(new Error('Service Unavailable'), {status: 503})),
      sendAlert: (payload: {key: string; message: string}) => {
        alerts.push(payload);
        return Promise.resolve({ok: true});
      },
    } as unknown as serverArena.Client;
    const tourCoord = new tournament.Coordinator({
      client: fakeClient,
    });
    await expect(tourCoord.completeTournamentWithRetry('1')).rejects.toThrow('Service Unavailable');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].key).toBe('tourney-complete-1');
  });

  test('prunes orphaned CAS blobs and surfaces 4 KiB stderr tail on failed smoke tests',
    async () => {
      const srcDir = path.join(tmpDir, 'bad-cas-src');
      fs.mkdirSync(srcDir, {recursive: true});
      const prefix = 'x'.repeat(400);
      const sentinel = 'RuntimeError: final traceback line preserved';
      fs.writeFileSync(
        path.join(srcDir, 'run'),
        `#!/bin/sh\nprintf '%s\\n%s\\n' '${prefix}' '${sentinel}' >&2\nexit 1\n`,
        {mode: 0o755}
      );
      fs.writeFileSync(path.join(srcDir, 'weights.bin'), Buffer.alloc(96 * 1024, 0x5a));
      const badTar = path.join(tmpDir, 'bad-cas.tar.gz');
      execFileSync('tar', ['-czf', badTar, '-C', srcDir, '.']);
      const badSha = crypto.createHash('sha256').update(fs.readFileSync(badTar)).digest('hex');

      const h = createMockCoordHarness('cas-prune-smoke');
      try {
        (h.coord.client as unknown as {
          getPendingSubmissions: () => Promise<serverArena.PendingSubmissionsResponse>;
        }).getPendingSubmissions = () => Promise.resolve({
          ladders: [{
            id: 'gen9customgame',
            slot: 'sv' as const,
            name: 'SV',
            format: 'gen9ou',
            team: 'harvested' as const,
            min: 2,
            status: 'active' as const,
            smokeTeams: [OU_TEAM_ONE, OU_TEAM_TWO],
          }],
          submissions: [{
            versionId: 31,
            agentId: 1,
            agentSlug: 'foul-play',
            agentName: 'Foul Play',
            version: '3.1.0',
            package: 'bundle' as const,
            url: `file://${badTar}`,
            sha256: badSha,
            ladders: ['gen9customgame'],
            tournaments: [],
            teamsByLadder: {},
          }],
        });
        await h.coord.processPendingSubmissions(
          new Map([['gen9customgame', {...h.ladderSnap, format: 'gen9ou'}]])
        );
        expect(h.reportedStatuses).toHaveLength(1);
        expect(h.reportedStatuses[0].smokeStatus).toBe('failed');
        expect(h.reportedStatuses[0].smokeError).toContain(sentinel);
        expect(fs.readdirSync(h.dirs.agents)).toEqual([]);
        const refsDir = path.join(h.dirs.cas, 'refs');
        expect(fs.existsSync(refsDir) ? fs.readdirSync(refsDir) : []).toEqual([]);
        const shardDirs = fs.existsSync(h.dirs.cas)
          ? fs.readdirSync(h.dirs.cas).filter(name => name !== 'refs')
          : [];
        expect(shardDirs).toEqual([]);
      } finally {
        h.stateDb.close();
      }
    });

  test('playNextScheduledMatch compresses completed days on idle active ladders', async () => {
    const h = createMockCoordHarness('idle-day-rollover');
    try {
      const pastDayDir = path.join(h.archiveLogsDir, 'gen9customgame', '2020-01-01');
      fs.mkdirSync(pastDayDir, {recursive: true});
      fs.writeFileSync(
        path.join(pastDayDir, 'gen9customgame-0000001a.log.json'),
        '{"log":["|win|A"]}\n'
      );

      // Zero local agents registered -> ladder is idle and schedules no match.
      const played = await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(played).toBeUndefined();
      expect(
        fs.existsSync(
          path.join(h.archiveLogsDir, 'gen9customgame', '2020-01', '2020-01-01.tar.zst')
        )
      ).toBe(true);
      expect(fs.existsSync(pastDayDir)).toBe(false);
    } finally {
      h.stateDb.close();
    }
  });

  test('archive.sh merges completed prior-month .tar.zst archives via arena/archive CLI', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    const curIdx = script.indexOf('CURRENT_MONTH="$(date -u +%Y-%m)"');
    const cmpIdx = script.indexOf('[[ "$MONTH_NAME" < "$CURRENT_MONTH" ]] || continue');
    const monthIdx = script.search(/MONTH_ARCHIVE=".*LADDER_DIR.*MONTH_NAME.*\.tar\.zst"/);
    const guardIdx = script.search(/if \(\( \$\{#DAY_ARCHIVES\[@\]\} > 0 \)\); then/);
    const mergeIdx = script.search(
      /node \/opt\/arena\/repo\/build\/arena\/archive merge --preset=solid "\$MONTH_ARCHIVE"/
    );
    const rmIdx = script.search(/rm -rf ".*LADDER_DIR.*MONTH_NAME.*"/);
    const closeGuardIdx = script.indexOf('\n      fi', guardIdx);
    expect(curIdx).toBeGreaterThan(0);
    expect(cmpIdx).toBeGreaterThan(curIdx);
    expect(monthIdx).toBeGreaterThan(cmpIdx);
    expect(guardIdx).toBeGreaterThan(monthIdx);
    expect(mergeIdx).toBeGreaterThan(guardIdx);
    expect(rmIdx).toBeGreaterThan(mergeIdx);
    expect(rmIdx).toBeLessThan(closeGuardIdx);
  });

  test('archive.sh stages SQLite backup and zstd compression outside /Volumes/Archive', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    const stageIdx = script.indexOf('STAGE_DIR="/Volumes/Staging"');
    const backupIdx = script.search(/\.backup '.*ESCAPED_TMP_DB.*'/);
    const zstdIdx = script.indexOf('zstd -19 -q --rm -f "$TMP_DB"');
    const cpIdx = script.search(/cp ".*TMP_DB.*\.zst" "\$TMP_ZST"/);
    const mvIdx = script.indexOf('mv -f "$TMP_ZST" "$OUT_ZST"');
    expect(stageIdx).toBeGreaterThan(0);
    expect(backupIdx).toBeGreaterThan(stageIdx);
    expect(zstdIdx).toBeGreaterThan(backupIdx);
    expect(cpIdx).toBeGreaterThan(zstdIdx);
    expect(mvIdx).toBeGreaterThan(cpIdx);
  });

  test('archive.sh cleans up staged SQLite WAL sidecars', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toMatch(
      /rm -f "\$TMP_DB" "\$\{TMP_DB\}-shm" "\$\{TMP_DB\}-wal" "\$\{TMP_DB\}\.zst"/
    );
    const checkIdx = script.indexOf('PRAGMA quick_check;');
    const rmSidecarIdx = script.search(/rm -f "\$\{TMP_DB\}-shm" "\$\{TMP_DB\}-wal"/);
    const zstdIdx = script.indexOf('zstd -19 -q --rm -f "$TMP_DB"');
    expect(rmSidecarIdx).toBeGreaterThan(checkIdx);
    expect(zstdIdx).toBeGreaterThan(rmSidecarIdx);
  });

  test('archive.sh verifies today backup reached GCS after gcloud storage rsync', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    const rsyncIdx = script.search(/gcloud storage rsync -r "\$BACKUP_DIR"/);
    const lsIdx = script.search(
      /gcloud storage ls ".*GCS_BUCKET.*\/db-backups\/.*BACKUP_NAME.*"/
    );
    expect(rsyncIdx).toBeGreaterThan(0);
    expect(lsIdx).toBeGreaterThan(rsyncIdx);
  });

  test('archive.sh runs PRAGMA quick_check and verify_zst_node before atomic publish', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toContain('PRAGMA quick_check;');
    expect(script.indexOf('verify_zst_node "$TMP_ZST"')).toBeLessThan(
      script.indexOf('mv -f "$TMP_ZST" "$OUT_ZST"')
    );
    expect(script.indexOf('verify_zst_node "$TMP_VPS_DEST"')).toBeLessThan(
      script.indexOf('mv -f "$TMP_VPS_DEST" "$VPS_OUT_ZST"')
    );
  });

  test('archive.sh pulls VPS backup with SHA-256 verification and checks GCS uploads', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toContain('/api/arena/backup');
    expect(script).toContain('x-content-sha256');
    expect(script).toMatch(/db-backups\/vps\/\$\{VPS_BACKUP_NAME\}/);
    expect(script).toMatch(/archives\/\$\{LATEST_LOG_REL\}/);
    expect(script).toContain('vpsGcsSyncedAt');
    expect(script).toContain('next.vpsError');
    expect(script).toContain('send_archive_alert "vps-archive"');
  });

  test('archive.sh passes bash syntax check', () => {
    expect(
      () => execFileSync('bash', ['-n', root('arena', 'scripts', 'archive.sh')])
    ).not.toThrow();
  });

  test('archive.sh continues audit, rollup, and GCS sync when VPS backup pull fails', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    const pullIdx = script.indexOf('if ! pull_vps_backup 2>"$VPS_ERR_LOG"; then');
    const rsyncIdx = script.indexOf('gcloud storage rsync -r "$BACKUP_DIR"');
    const finalFailIdx = script.indexOf('if [[ -n "$VPS_ERR_MSG" ]]; then');
    expect(pullIdx).toBeGreaterThan(0);
    expect(rsyncIdx).toBeGreaterThan(pullIdx);
    expect(finalFailIdx).toBeGreaterThan(rsyncIdx);
    expect(script).toMatch(/\[\[ -z "\$VPS_ERR_MSG" && -n "\$\{VPS_OUT_ZST:-\}"/);
  });

  test('writeArchivedGameLog sends archive-log-write alert on failure', () => {
    const h = createMockCoordHarness('log-write-alert-fail');
    try {
      const writeLog = (h.coord as unknown as {
        writeArchivedGameLog: (
          ladderId: string,
          matchId: string,
          suffix: 'a' | 'b',
          log: string,
          daySeconds: number
        ) => void;
      }).writeArchivedGameLog.bind(h.coord);

      fs.mkdirSync(h.archiveLogsDir, {recursive: true});
      fs.writeFileSync(path.join(h.archiveLogsDir, 'gen9customgame'), 'not-a-dir');

      const origError = console.error;
      console.error = () => {};
      try {
        writeLog('gen9customgame', 'gen9customgame-0000001', 'a', '|start\n', 1_760_000_000);
      } finally {
        console.error = origError;
      }
      expect(h.alerts).toHaveLength(1);
      expect(h.alerts[0]).toMatchObject({key: 'archive-log-write'});
      expect(h.alerts[0].resolved).toBeUndefined();
      expect(h.alerts[0].message).toContain('gen9customgame-0000001a.log.json');
    } finally {
      h.stateDb.close();
    }
  });

  test('writeArchivedGameLog sends resolved archive-log-write alert on recovery', () => {
    const h = createMockCoordHarness('log-write-alert-recover');
    try {
      const writeLog = (h.coord as unknown as {
        writeArchivedGameLog: (
          ladderId: string,
          matchId: string,
          suffix: 'a' | 'b',
          log: string,
          daySeconds: number
        ) => void;
      }).writeArchivedGameLog.bind(h.coord);

      fs.mkdirSync(h.archiveLogsDir, {recursive: true});
      const blocker = path.join(h.archiveLogsDir, 'gen9customgame');
      fs.writeFileSync(blocker, 'not-a-dir');

      const origError = console.error;
      console.error = () => {};
      try {
        writeLog('gen9customgame', 'gen9customgame-0000001', 'a', '|start\n', 1_760_000_000);
      } finally {
        console.error = origError;
      }
      fs.rmSync(blocker, {force: true});
      writeLog('gen9customgame', 'gen9customgame-0000001', 'b', '|start\n', 1_760_000_000);
      expect(h.alerts).toHaveLength(2);
      expect(h.alerts[1]).toEqual({
        key: 'archive-log-write',
        message: 'Battle log archive writes recovered.',
        resolved: true,
      });
    } finally {
      h.stateDb.close();
    }
  });

  test('archive.sh posts failure alert to /api/arena/alert on non-zero exit', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toContain('trap on_exit EXIT');
    expect(script).toContain('/api/arena/alert');
    expect(script).toContain('send_archive_alert "arena-archive"');
  });

  test('archive.sh refuses to run while a live match holds match.lock', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toContain('MATCH_LOCK="/opt/arena/state/match.lock"');
    expect(script).toContain('refusing to run archive.sh while rated match');
    expect(script.indexOf('trap on_exit EXIT')).toBeLessThan(script.indexOf('ACTIVE_MATCH_PID'));
  });

  test('maintenance.sh waits for active match or deploy locks before archiving', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'maintenance.sh'), 'utf8');
    const maintIdx = script.search(/mv -f ".*MAINT_LOCK.*\.tmp\.\$\$" "\$MAINT_LOCK"/);
    const matchWaitIdx = script.indexOf('if [[ -f "$MATCH_LOCK" ]]; then');
    const deployWaitIdx = script.indexOf('if [[ -z "$BLOCKER" && -f "$DEPLOY_LOCK" ]]; then');
    const archiveIdx = script.search(/".*SCRIPT_DIR.*\/archive\.sh"/);
    const swIdx = script.indexOf('"/usr/sbin/softwareupdate"');
    expect(maintIdx).toBeGreaterThan(0);
    expect(matchWaitIdx).toBeGreaterThan(maintIdx);
    expect(deployWaitIdx).toBeGreaterThan(matchWaitIdx);
    expect(archiveIdx).toBeGreaterThan(deployWaitIdx);
    expect(swIdx).toBeGreaterThan(archiveIdx);
    expect(script).toContain('timeout: 120_000');
    expect(script).toContain('release_maint_lock');
    expect(script).toContain("trap 'exit 143' TERM");
    expect(script).not.toContain('ARENA_STATE_DIR');
    expect(script).not.toContain('ARENA_MAINT_WAIT_SECONDS');

    const deployScript = fs.readFileSync(root('arena', 'scripts', 'deploy.sh'), 'utf8');
    expect(deployScript).toContain('[ ! -f "$dst" ] || ! cmp -s "$src" "$dst"');

    const archiveScript = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(archiveScript).not.toContain('softwareupdate');

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-maint-lock-'));
    try {
      expect(arenaIndex.isMaintenanceLockActive(stateDir)).toBe(false);
      fs.writeFileSync(path.join(stateDir, 'maintenance.lock'), `${process.pid}\n`);
      expect(arenaIndex.isMaintenanceLockActive(stateDir)).toBe(true);

      // Stale lock from a dead PID is cleared automatically.
      fs.writeFileSync(path.join(stateDir, 'maintenance.lock'), '99999999\n');
      expect(arenaIndex.isMaintenanceLockActive(stateDir)).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'maintenance.lock'))).toBe(false);

      // Match lock writes current PID and releases only for its own PID.
      arenaIndex.acquireMatchLock(stateDir, process.pid);
      expect(fs.readFileSync(path.join(stateDir, 'match.lock'), 'utf8').trim())
        .toBe(String(process.pid));
      arenaIndex.releaseMatchLock(stateDir, process.pid + 1);
      expect(fs.existsSync(path.join(stateDir, 'match.lock'))).toBe(true);
      arenaIndex.releaseMatchLock(stateDir, process.pid);
      expect(fs.existsSync(path.join(stateDir, 'match.lock'))).toBe(false);
    } finally {
      fs.rmSync(stateDir, {recursive: true, force: true});
    }
  });

  test('maintenance.sh loads compiled parseMacSoftwareUpdate without hiding errors', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'maintenance.sh'), 'utf8');
    expect(script).toContain(
      'export PATH="/opt/arena/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"'
    );
    expect(script).toContain('path.join(process.env.REPO_DIR, "build", "server", "system")');
    expect(script).toContain('if (res.error || !/No new software available');
    expect(script).toContain("' >/dev/null || true");
    expect(script).not.toContain('>/dev/null 2>&1 || true');

    const rawOut = execFileSync(process.execPath, [
      '-e',
      'const path = require("path");' +
        'const {parseMacSoftwareUpdate} = require(' +
        '  path.join(process.env.REPO_DIR, "build", "server", "system")' +
        ');' +
        'process.stdout.write(JSON.stringify([' +
        '  parseMacSoftwareUpdate("No new software available.\\n", 1000),' +
        '  parseMacSoftwareUpdate(' +
        '    "* Label: macOS 15.6\\n\\tTitle: macOS 15.6, Action: restart\\n", 2000' +
        '  )' +
        ']));',
    ], {
      encoding: 'utf8',
      env: {...process.env, REPO_DIR: root()},
    });
    expect(JSON.parse(rawOut)).toEqual([
      {pending: 0, rebootRequired: false, checkedAt: 1000},
      {pending: 1, rebootRequired: true, checkedAt: 2000, summary: 'macOS 15.6'},
    ]);
  });

  test('timerSettingsForFormat respects custom VGC Timer rules', () => {
    const customVgc = serverArena.timerSettingsForFormat('gen9doublesou', ['VGC Timer']);
    expect(customVgc.startingSeconds).toBe(420);
    expect(customVgc.addPerTurnSeconds).toBe(0);
    expect(customVgc.timeoutAutoChoose).toBe(true);

    const negatedVgc = serverArena.timerSettingsForFormat(
      'gen9championsvgc2026regmc',
      ['!VGC Timer']
    );
    expect(negatedVgc.startingSeconds).toBe(150);
    expect(negatedVgc.addPerTurnSeconds).toBe(25);
    expect(negatedVgc.timeoutAutoChoose).toBe(false);
  });

  test('flushOutbox strips diagnostics on 413 for submission-status', async () => {
    const h = createMockCoordHarness('outbox-413');
    const seen: serverArena.SubmissionStatusPayload[] = [];
    const origReport = h.coord.client.reportSubmissionStatus.bind(h.coord.client);
    h.coord.client.reportSubmissionStatus = (payload: serverArena.SubmissionStatusPayload) => {
      seen.push(payload);
      if (payload.diagnostics?.length) {
        return Promise.reject(Object.assign(new Error('Payload Too Large'), {status: 413}));
      }
      return origReport(payload);
    };
    try {
      h.stateDb.enqueueOutbox('submission-status', {
        versionId: 42,
        smokeStatus: 'staged',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 10,
          endReason: 'win',
          durationMillis: 500,
          battleLog: '|turn|1\n',
        }],
      });
      const flushed = await h.coord.flushOutbox();
      expect(flushed).toBe(1);
      expect(h.stateDb.listOutbox()).toHaveLength(0);
      expect(seen).toHaveLength(2);
      expect(seen[0].diagnostics).toHaveLength(1);
      expect(seen[1].diagnostics).toBeUndefined();
    } finally {
      h.stateDb.close();
    }
  });

  test('syncActivatedAgents omits local_agents row when cold archival fails', async () => {
    const h = createMockCoordHarness('sync-cold-fail');
    try {
      // Replace cold dir with a regular file so archiveColdAgent throws.
      fs.mkdirSync(path.dirname(h.dirs.cold), {recursive: true});
      fs.rmSync(h.dirs.cold, {recursive: true, force: true});
      fs.writeFileSync(h.dirs.cold, 'not-a-directory');

      let archivedCalls = 0;
      h.coord.client.getActivatedArtifact = (versionId: number) => Promise.resolve({
        versionId,
        agentId: 10,
        agentSlug: 'alpha',
        agentName: 'Alpha',
        version: '1.0',
        package: 'bundle',
        url: `file://${bundleTar}`,
        sha256: bundleSha,
      });
      h.coord.client.markArtifactArchived = () => {
        archivedCalls++;
        return Promise.resolve({ok: true as const});
      };

      const installed = await h.coord.syncActivatedAgents([99]);
      expect(installed).toBe(0);
      expect(archivedCalls).toBe(0);
      expect(h.stateDb.getLocalAgent(99)).toBeUndefined();
      expect(fs.existsSync(path.join(h.dirs.agents, 'alpha-1.0-v99'))).toBe(false);
    } finally {
      h.stateDb.close();
    }
  });

  test('tryAcquireMatchLock yields without leaving match.lock when maintenance is active', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-dekker-lock-'));
    try {
      expect(arenaIndex.tryAcquireMatchLock(stateDir, process.pid)).toBe(true);
      expect(fs.existsSync(path.join(stateDir, 'match.lock'))).toBe(true);
      arenaIndex.releaseMatchLock(stateDir, process.pid);

      fs.writeFileSync(path.join(stateDir, 'maintenance.lock'), `${process.pid}\n`);
      expect(arenaIndex.tryAcquireMatchLock(stateDir, process.pid)).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'match.lock'))).toBe(false);
    } finally {
      fs.rmSync(stateDir, {recursive: true, force: true});
    }
  });

  test('isDeployLockActive reports live deploy.lock PID', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-deploy-lock-'));
    try {
      expect(arenaIndex.isDeployLockActive(stateDir)).toBe(false);
      fs.writeFileSync(path.join(stateDir, 'deploy.lock'), `${process.pid}\n`);
      expect(arenaIndex.isDeployLockActive(stateDir)).toBe(true);
      expect(arenaIndex.isPauseLockActive(stateDir)).toBe(true);
    } finally {
      fs.rmSync(stateDir, {recursive: true, force: true});
    }
  });

  test('isDeployLockActive clears stale deploy.lock PID', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-deploy-stale-'));
    try {
      fs.writeFileSync(path.join(stateDir, 'deploy.lock'), '99999999\n');
      expect(arenaIndex.isDeployLockActive(stateDir)).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'deploy.lock'))).toBe(false);
    } finally {
      fs.rmSync(stateDir, {recursive: true, force: true});
    }
  });

  test('tryAcquireMatchLock yields without leaving match.lock when deploy.lock is active', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-deploy-dekker-'));
    try {
      fs.writeFileSync(path.join(stateDir, 'deploy.lock'), `${process.pid}\n`);
      expect(arenaIndex.tryAcquireMatchLock(stateDir, process.pid)).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'match.lock'))).toBe(false);
    } finally {
      fs.rmSync(stateDir, {recursive: true, force: true});
    }
  });

  test('deploy.sh waits for active locks under deploy.lock before mutating', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'deploy.sh'), 'utf8');
    const fetchIdx = script.indexOf('git fetch origin main');
    const lockIdx = script.search(/mv -f ".*DEPLOY_LOCK.*\.tmp\.\$\$" "\$DEPLOY_LOCK"/);
    const matchWaitIdx = script.indexOf('if [[ -f "$MATCH_LOCK" ]]; then');
    const maintWaitIdx = script.indexOf('if [[ -z "$BLOCKER" && -f "$MAINT_LOCK" ]]; then');
    const mergeIdx = script.indexOf('git merge --ff-only origin/main');
    const compileIdx = script.indexOf('npm run compile', mergeIdx);
    const sigIdx = script.indexOf('launchctl kill SIGUSR1 system/ai.pkmn.arena');
    expect(fetchIdx).toBeGreaterThan(0);
    expect(lockIdx).toBeGreaterThan(fetchIdx);
    expect(matchWaitIdx).toBeGreaterThan(lockIdx);
    expect(maintWaitIdx).toBeGreaterThan(matchWaitIdx);
    expect(mergeIdx).toBeGreaterThan(maintWaitIdx);
    expect(compileIdx).toBeGreaterThan(mergeIdx);
    expect(sigIdx).toBeGreaterThan(compileIdx);
    expect(script).toContain('trap cleanup EXIT');
    expect(script).toContain('config/ladders.yml');
    expect(script).toContain("trap 'exit 143' TERM");
    expect(script).toContain("trap 'exit 130' INT");
    expect(script).toContain("trap 'exit 129' HUP");
    expect(script).not.toContain('ARENA_STATE_DIR');
  });

  test('deploy.sh gates compilation on NEEDS_COMPILE including transitive Arena files', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'deploy.sh'), 'utf8');
    const restartBlockStart = script.indexOf('NEEDS_RESTART=0');
    const compileCheckIdx = script.indexOf('NEEDS_COMPILE=0');
    const restartBlock = script.slice(restartBlockStart, compileCheckIdx);
    expect(restartBlock).toContain('static/');
    expect(restartBlock).toContain('tsconfig.json');
    expect(restartBlock).toContain('tsconfig.build.json');
    expect(script).toContain('npm install --omit=dev --silent');
    expect(script).toContain('trap rollback ERR');
    expect(script).toContain('[ ! -x /opt/arena/bin/limit ] ||');
    expect(script).toContain('arena/config/pf.anchor:/etc/pf.anchors/ai.pkmn.arena');
    expect(script).toContain(
      'arena/config/sshd-arena.conf:/etc/ssh/sshd_config.d/100-arena-hardening.conf'
    );
    const compileGateIdx = script.lastIndexOf('if [ "$NEEDS_COMPILE" -ne 0 ]; then');
    const compileIdx = script.indexOf('npm run compile', compileGateIdx);
    expect(compileGateIdx).toBeGreaterThan(compileCheckIdx);
    expect(compileIdx).toBeGreaterThan(compileGateIdx);
  });

  test('deploy.sh recommends SIGUSR1 rather than kickstart -k after setup-arena.sh', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'deploy.sh'), 'utf8');
    expect(script).toContain(
      './arena/scripts/setup-arena.sh && sudo launchctl kill SIGUSR1 system/ai.pkmn.arena'
    );
    expect(script).not.toContain('kickstart -k system/ai.pkmn.arena');
  });

  test('publishPoolsLadders skips upload when coordinator is draining', async () => {
    const h = createMockCoordHarness('publish-drain');
    try {
      const ladderDir = path.join(h.dirs.logs, 'gen9vgc2026regf20260401');
      fs.mkdirSync(ladderDir, {recursive: true});
      fs.writeFileSync(path.join(ladderDir, '2026-04.tar.zst'), 'dummy-zst');
      h.coord.requestDrain();
      expect(await h.coord.publishPoolsLadders(
        ['gen9vgc2026regf20260401'],
        1_760_000_000
      )).toBe(0);
      expect(
        fs.existsSync(path.join(ladderDir, 'gen9vgc2026regf20260401-logs.tar.zst'))
      ).toBe(false);
    } finally {
      h.stateDb.close();
    }
  });

  test('publishPoolsLadders stops when shouldYield returns true', async () => {
    const h = createMockCoordHarness('publish-pause');
    try {
      const ladderDir = path.join(h.dirs.logs, 'gen9vgc2026regf20260402');
      fs.mkdirSync(ladderDir, {recursive: true});
      fs.writeFileSync(path.join(ladderDir, '2026-04.tar.zst'), 'dummy-zst');
      expect(await h.coord.publishPoolsLadders(
        ['gen9vgc2026regf20260402'],
        1_760_000_000,
        () => true
      )).toBe(0);
      expect(
        fs.existsSync(path.join(ladderDir, 'gen9vgc2026regf20260402-logs.tar.zst'))
      ).toBe(false);
    } finally {
      h.stateDb.close();
    }
  });

  test('publishPoolsLadders excludes today directory for settling pools ladders', async () => {
    const h = createMockCoordHarness('publish-settling');
    try {
      const ladderId = 'gen9vgc2026regf20260403';
      const ladderDir = path.join(h.dirs.logs, ladderId);
      const yesterdayDir = path.join(ladderDir, '2025-10-08');
      const todayDir = path.join(ladderDir, '2025-10-09');
      fs.mkdirSync(yesterdayDir, {recursive: true});
      fs.mkdirSync(todayDir, {recursive: true});
      fs.writeFileSync(path.join(yesterdayDir, 'match1a.log.json'), '{"log":["|turn|1"]}\n');
      fs.writeFileSync(path.join(todayDir, 'match2a.log.json'), '{"log":["|turn|2"]}\n');

      // 2025-10-09T12:00:00Z
      const nowSec = Math.floor(Date.UTC(2025, 9, 9, 12, 0, 0) / 1000);
      const published = await h.coord.publishPoolsLadders(
        [ladderId],
        nowSec,
        undefined,
        new Set([ladderId])
      );
      expect(published).toBe(1);
      expect(h.uploadedArchives.map(u => u.ladderId)).toEqual([ladderId]);
      expect(fs.existsSync(yesterdayDir)).toBe(false);
      expect(fs.existsSync(path.join(todayDir, 'match2a.log.json'))).toBe(true);
    } finally {
      h.stateDb.close();
    }
  });

  test('playNextScheduledMatch finalizes archive when a settling pools ladder archives',
    async () => {
      const h = createMockCoordHarness('publish-settling-outofband');
      try {
        const ladderId = 'gen9vgc2026regf20260404';
        const ladderDir = path.join(h.dirs.logs, ladderId);
        const today = new Date().toISOString().slice(0, 10);
        const todayDir = path.join(ladderDir, today);
        fs.mkdirSync(todayDir, {recursive: true});
        fs.writeFileSync(path.join(todayDir, 'finala.log.json'), '{"log":["|turn|1"]}\n');

        const settlingSnap: coordinator.LadderSnapshot = {
          id: ladderId,
          slot: 'vgc',
          format: 'gen9championsvgc2026regmc',
          team: 'pools',
          status: 'settling',
          min: 4,
          entries: [],
          pairAggregates: [],
        };
        await h.coord.playNextScheduledMatch([settlingSnap]);
        expect(h.uploadedArchives).toEqual([]);
        expect(fs.existsSync(path.join(todayDir, 'finala.log.json'))).toBe(true);

        // Next poll omits the ladder (archived out-of-band): finalize solid archive with today.
        await h.coord.playNextScheduledMatch([]);
        expect(h.uploadedArchives.map(u => u.ladderId)).toEqual([ladderId]);
        expect(fs.existsSync(todayDir)).toBe(false);
      } finally {
        h.stateDb.close();
      }
    });

  test('publishPoolsLadders finalizes unfinalized archived pools ladders once', async () => {
    const h = createMockCoordHarness('publish-archived-recovery');
    try {
      const ladderId = 'gen9vgc2026regf20260405';
      const ladderDir = path.join(h.dirs.logs, ladderId);
      const dayDir = path.join(ladderDir, '2025-10-09');
      fs.mkdirSync(dayDir, {recursive: true});
      fs.writeFileSync(path.join(dayDir, 'finala.log.json'), '{"log":["|turn|1"]}\n');

      const nowSec = Math.floor(Date.UTC(2025, 9, 9, 18, 0, 0) / 1000);
      expect(await h.coord.publishPoolsLadders([], nowSec, undefined, undefined, [ladderId]))
        .toBe(1);
      expect(h.uploadedArchives.map(u => u.ladderId)).toEqual([ladderId]);
      expect(fs.existsSync(dayDir)).toBe(false);
      expect(fs.existsSync(path.join(ladderDir, '.archive-finalized'))).toBe(true);

      expect(await h.coord.publishPoolsLadders([], nowSec + 600, undefined, undefined, [ladderId]))
        .toBe(0);
      expect(h.uploadedArchives).toHaveLength(1);
    } finally {
      h.stateDb.close();
    }
  });

  test('publishPoolsLadders retries archived pools finalization after transient upload error',
    async () => {
      const h = createMockCoordHarness('publish-archived-retry', {failArchiveUploads: 1});
      try {
        const ladderId = 'gen9vgc2026regf20260406';
        const ladderDir = path.join(h.dirs.logs, ladderId);
        const dayDir = path.join(ladderDir, '2025-10-09');
        fs.mkdirSync(dayDir, {recursive: true});
        fs.writeFileSync(path.join(dayDir, 'finala.log.json'), '{"log":["|turn|1"]}\n');

        const nowSec = Math.floor(Date.UTC(2025, 9, 9, 18, 0, 0) / 1000);
        const origError = console.error;
        console.error = () => undefined;
        try {
          expect(await h.coord.publishPoolsLadders([], nowSec, undefined, undefined, [ladderId]))
            .toBe(0);
        } finally {
          console.error = origError;
        }
        expect(h.uploadedArchives).toEqual([]);
        expect(fs.existsSync(path.join(ladderDir, '.archive-finalized'))).toBe(false);

        // Retry skipped during cooldown, then succeeds after cooldown expires.
        expect(await h.coord.publishPoolsLadders([], nowSec + 60, undefined, undefined, [ladderId]))
          .toBe(0);
        expect(
          await h.coord.publishPoolsLadders([], nowSec + 301, undefined, undefined, [ladderId])
        ).toBe(1);
        expect(h.uploadedArchives.map(u => u.ladderId)).toEqual([ladderId]);
        expect(fs.existsSync(path.join(ladderDir, '.archive-finalized'))).toBe(true);
      } finally {
        h.stateDb.close();
      }
    });

  test('syncActivatedAgents prunes discarded staged builds while keeping outbox-pending ones',
    async () => {
      const h = createMockCoordHarness('prune-staged');
      try {
        const stagedDir = path.join(h.dirs.agents, 'alpha-1.0-v41');
        const outboxDir = path.join(h.dirs.agents, 'alpha-1.1-v42');
        fs.mkdirSync(stagedDir, {recursive: true});
        fs.mkdirSync(outboxDir, {recursive: true});
        fs.writeFileSync(path.join(stagedDir, 'run'), '#!/bin/sh\n', {mode: 0o755});
        fs.writeFileSync(path.join(outboxDir, 'run'), '#!/bin/sh\n', {mode: 0o755});

        h.stateDb.upsertLocalAgent({
          versionId: 41,
          agentId: 1,
          slug: 'alpha',
          version: '1.0',
          mode: 'native',
          target: 'alpha-1.0-v41',
          residency: 'staged',
          unpackedBytes: 1024,
        });
        h.stateDb.upsertLocalAgent({
          versionId: 42,
          agentId: 1,
          slug: 'alpha',
          version: '1.1',
          mode: 'native',
          target: 'alpha-1.1-v42',
          residency: 'staged',
          unpackedBytes: 1024,
        });
        h.stateDb.enqueueOutbox('submission-status', {versionId: 42, smokeStatus: 'staged'});

        await h.coord.syncActivatedAgents([], {stagedVersionIds: []});
        expect(h.stateDb.getLocalAgent(41)).toBeUndefined();
        expect(fs.existsSync(stagedDir)).toBe(false);
        expect(h.stateDb.getLocalAgent(42)?.residency).toBe('staged');
        expect(fs.existsSync(outboxDir)).toBe(true);
      } finally {
        h.stateDb.close();
      }
    });

  test('syncActivatedAgents deletes wiped hot or cold bundles while preserving archived ones',
    async () => {
      const h = createMockCoordHarness('prune-wiped');
      try {
        const wipedDir = path.join(h.dirs.agents, 'mocca-0.1-v51');
        const wipedArchive = path.join(h.dirs.cold, 'mocca-0.1-v51.tar.zst');
        const keptArchive = path.join(h.dirs.cold, 'legacy-1.0-v52.tar.zst');
        fs.mkdirSync(wipedDir, {recursive: true});
        fs.mkdirSync(h.dirs.cold, {recursive: true});
        fs.writeFileSync(path.join(wipedDir, 'run'), '#!/bin/sh\n', {mode: 0o755});
        fs.writeFileSync(wipedArchive, 'fake-zst');
        fs.writeFileSync(keptArchive, 'fake-zst');

        h.stateDb.upsertLocalAgent({
          versionId: 51,
          agentId: 1,
          slug: 'mocca',
          version: '0.1',
          mode: 'native',
          target: 'mocca-0.1-v51',
          residency: 'hot',
          unpackedBytes: 1024,
        });
        h.stateDb.upsertLocalAgent({
          versionId: 52,
          agentId: 2,
          slug: 'legacy',
          version: '1.0',
          mode: 'native',
          target: 'legacy-1.0-v52',
          residency: 'cold',
          unpackedBytes: 2048,
        });

        await h.coord.syncActivatedAgents([], {stagedVersionIds: [], knownVersionIds: [52]});
        expect(h.stateDb.getLocalAgent(51)).toBeUndefined();
        expect(fs.existsSync(wipedDir)).toBe(false);
        expect(fs.existsSync(wipedArchive)).toBe(false);
        expect(h.stateDb.getLocalAgent(52)?.residency).toBe('cold');
        expect(fs.existsSync(keptArchive)).toBe(true);
      } finally {
        h.stateDb.close();
      }
    });

  test('flushOutbox drops 409 match-complete for wiped version without blocking later items',
    async () => {
      const stateDb = new arenaDb.Database(':memory:');
      try {
        const delivered: string[] = [];
        const fakeClient = {
          completeMatch: (payload: serverArena.MatchCompletePayload) => {
            if (payload.match.id === 'wiped-m1') {
              return Promise.reject(
                Object.assign(new Error('Unknown versionId in match (51 vs 52)'), {status: 409})
              );
            }
            delivered.push(payload.match.id);
            return Promise.resolve({ok: true, duplicate: false});
          },
        } as unknown as serverArena.Client;
        const coord = new coordinator.Coordinator({
          client: fakeClient,
          stateDb,
        });
        stateDb.enqueueOutbox(
          'match-complete',
          {
            match: {id: 'wiped-m1', ladderId: 'gen1ou', p1VersionId: 51, p2VersionId: 52},
          } as unknown as serverArena.MatchCompletePayload
        );
        stateDb.enqueueOutbox(
          'match-complete',
          {
            match: {id: 'healthy-m2', ladderId: 'gen1ou', p1VersionId: 52, p2VersionId: 53},
          } as unknown as serverArena.MatchCompletePayload
        );

        const origError = console.error;
        console.error = () => undefined;
        let flushed: number;
        try {
          flushed = await coord.flushOutbox();
        } finally {
          console.error = origError;
        }
        expect(flushed).toBe(1);
        expect(delivered).toEqual(['healthy-m2']);
        expect(stateDb.listOutbox()).toEqual([]);
      } finally {
        stateDb.close();
      }
    });

  test('arena DB migration 0001-staged-local-agents upgrades existing local_agents rows', () => {
    const migTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-mig-0001-'));
    try {
      const preSchemaDir = path.join(migTmp, 'pre-schema');
      const emptyMigDir = path.join(migTmp, 'empty-mig');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(emptyMigDir, {recursive: true});
      for (const file of fs.readdirSync(arenaDb.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let sql = fs.readFileSync(path.join(arenaDb.SCHEMA_DIR, file), 'utf8');
        if (file === 'local-agents.sql') {
          sql = sql.replace(
            "CHECK (residency IN ('staged', 'hot', 'cold'))",
            "CHECK (residency IN ('hot', 'cold'))"
          );
        } else if (file === 'local-matches.sql') {
          const droppedCol = new RegExp(
            '^\\s*(g1_p[12]_pokemon|g1_win_history|g1_duration_millis|' +
            'g1_p[12]_cpu_cores|g1_p[12]_gpu_percent|g1_p[12]_errors_json)\\b'
          );
          sql = sql
            .split('\n')
            .filter(line => !droppedCol.test(line))
            .join('\n')
            .replace(/g1_p2_team_preview_millis INTEGER,/, 'g1_p2_team_preview_millis INTEGER');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), sql, 'utf8');
      }

      const dbPath = path.join(migTmp, 'arena.sqlite');
      const legacy = new arenaDb.Database(dbPath, {
        schemaDir: preSchemaDir,
        migrationDir: emptyMigDir,
        now: 1_760_000_000,
      });
      legacy.upsertLocalAgent({
        versionId: 7,
        agentId: 1,
        slug: 'alpha',
        version: '1.0',
        mode: 'native',
        target: 'alpha-1.0-v7',
        residency: 'hot',
        unpackedBytes: 2048,
        now: 1_760_000_000,
      });
      legacy.close();

      const migrated = new arenaDb.Database(dbPath, {now: 1_760_000_010});
      try {
        expect(migrated.getLocalAgent(7)?.residency).toBe('hot');
        migrated.upsertLocalAgent({
          versionId: 8,
          agentId: 1,
          slug: 'alpha',
          version: '1.1',
          mode: 'native',
          target: 'alpha-1.1-v8',
          residency: 'staged',
          unpackedBytes: 4096,
          now: 1_760_000_010,
        });
        expect(migrated.getLocalAgent(8)?.residency).toBe('staged');
        migrated.createMatchCheckpoint({
          id: 'gen9ou-0000010',
          ladderId: 'gen9ou20261109',
          format: 'gen9ou',
          teamMode: 'harvested',
          seed: '1,2,3,4',
          p1: {
            versionId: 7,
            agentId: 1,
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0',
            mode: 'native',
            target: 'alpha-1.0-v7',
            teamPacked: 'pikachu',
          },
          p2: {
            versionId: 8,
            agentId: 1,
            slug: 'alpha',
            name: 'Alpha',
            version: '1.1',
            mode: 'native',
            target: 'alpha-1.1-v8',
            teamPacked: 'raichu',
          },
          startedAt: 1_760_000_010,
        });
        migrated.checkpointGame1Complete({
          id: 'gen9ou-0000010',
          outcome: 'W',
          turns: 22,
          endReason: 'win',
          durationMillis: 42_500,
          p1: {
            bankSeconds: 140,
            ram: 512,
            turnMillis: 120,
            pokemon: [
              {percent: 82, color: 'green'},
              {percent: 0, color: 'fainted'},
            ],
          },
          p2: {
            bankSeconds: 130,
            ram: 512,
            turnMillis: 140,
            pokemon: [
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ],
          },
          winHistory: [{turn: 1, p1: 0.61, p2: 0.39}],
        });
        const cp = migrated.getMatchCheckpoint('gen9ou-0000010');
        expect(cp?.g1?.durationMillis).toBe(42_500);
        expect(cp?.g1?.p1.pokemon).toEqual([
          {percent: 82, color: 'green'},
          {percent: 0, color: 'fainted'},
        ]);
        expect(cp?.g1?.p2.pokemon).toEqual([
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ]);
        expect(cp?.g1?.winHistory).toEqual([{turn: 1, p1: 0.61, p2: 0.39}]);
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(migTmp, {recursive: true, force: true});
    }
  });

  test('recyclePodmanVm polls podman info until restarted VM socket is ready', async () => {
    const calls: string[] = [];
    let infoChecks = 0;
    let sleeps = 0;
    await coordinator.recyclePodmanVm({
      exec: (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        if (file === 'podman' && args[0] === 'info') {
          infoChecks++;
          if (infoChecks < 2) return Promise.reject(new Error('socket not ready'));
        }
        return Promise.resolve();
      },
      sleep: () => {
        sleeps++;
        return Promise.resolve();
      },
    });
    expect(calls).toEqual([
      'podman machine stop podman-machine-default',
      'sudo -n /bin/launchctl kickstart -k system/ai.pkmn.podman',
      'podman info --format {{.Host.OS}}',
      'podman info --format {{.Host.OS}}',
    ]);
    expect(sleeps).toBe(1);
  });

  test('recyclePodmanVm still restarts service when podman machine stop fails', async () => {
    const calls: string[] = [];
    const origError = console.error;
    console.error = () => undefined;
    try {
      await coordinator.recyclePodmanVm({
        exec: (file, args) => {
          calls.push(`${file} ${args.join(' ')}`);
          if (file === 'podman' && args[0] === 'machine') {
            return Promise.reject(new Error('already stopped'));
          }
          return Promise.resolve();
        },
        sleep: () => Promise.resolve(),
      });
    } finally {
      console.error = origError;
    }
    expect(calls).toEqual([
      'podman machine stop podman-machine-default',
      'sudo -n /bin/launchctl kickstart -k system/ai.pkmn.podman',
      'podman info --format {{.Host.OS}}',
    ]);
  });

  test('playNextScheduledMatch recycles Podman VM after a container match', async () => {
    let recycles = 0;
    const h = createMockCoordHarness('recycle-container-match', {
      recyclePodmanVm: () => {
        recycles++;
      },
    });
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 1,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 120,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 120,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      value: () => Promise.resolve(fakeResult),
    });
    try {
      h.stateDb.upsertLocalAgent({
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
        mode: 'container',
        target: 'foul-play-3.0.0-v30',
        residency: 'hot',
        unpackedBytes: 1024,
      });
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
      const played = await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(played?.ladderId).toBe('gen9customgame');
      expect(recycles).toBe(1);
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('playNextScheduledMatch skips Podman VM recycle after a native-only match', async () => {
    let recycles = 0;
    const h = createMockCoordHarness('skip-recycle-native-match', {
      recyclePodmanVm: () => {
        recycles++;
      },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
      const played = await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(played?.ladderId).toBe('gen9customgame');
      expect(recycles).toBe(0);
    } finally {
      h.stateDb.close();
    }
  });

  test('recyclePodmanVm skips stop when already draining', async () => {
    const calls: string[] = [];
    await coordinator.recyclePodmanVm({
      isDraining: () => true,
      exec: (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        return Promise.resolve();
      },
      sleep: () => Promise.resolve(),
    });
    expect(calls).toEqual([]);
  });

  test('recyclePodmanVm still kickstarts service if drain begins during stop', async () => {
    const calls: string[] = [];
    let draining = false;
    await coordinator.recyclePodmanVm({
      isDraining: () => draining,
      exec: (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        if (file === 'podman' && args[0] === 'machine') {
          draining = true;
        }
        return Promise.resolve();
      },
      sleep: () => Promise.resolve(),
    });
    expect(calls).toEqual([
      'podman machine stop podman-machine-default',
      'sudo -n /bin/launchctl kickstart -k system/ai.pkmn.podman',
    ]);
  });

  test('processPendingSubmissions reports OCI status before recycling Podman VM', async () => {
    const events: string[] = [];
    const rootDir = path.join(tmpDir, 'smoke-oci-order');
    const stateDb = new arenaDb.Database(':memory:');
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 1,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 120,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 120,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    const origPullDesc = Object.getOwnPropertyDescriptor(packages, 'pullAndVerifyOciImage')!;
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(packages, 'pullAndVerifyOciImage', {
      configurable: true,
      enumerable: true,
      get: () => (): packages.UnpackResult => ({sha256: 'a'.repeat(64), unpackedBytes: 2048}),
    });
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      value: () => Promise.resolve(fakeResult),
    });
    const fakeClient = {
      getPendingSubmissions: () => Promise.resolve({
        ladders: [],
        submissions: [{
          versionId: 99,
          agentId: 1,
          agentSlug: 'foul-play',
          agentName: 'Foul Play',
          version: '4.0.0',
          package: 'oci' as const,
          url: 'ghcr.io/pmariglia/foul-play:4.0.0',
          sha256: 'a'.repeat(64),
          ladders: ['gen9customgame'],
          tournaments: [],
          teamsByLadder: {},
        }],
      }),
      reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
        events.push(`status:${payload.smokeStatus}`);
        return Promise.resolve({
          ok: true as const,
          versionId: payload.versionId,
          smokeStatus: payload.smokeStatus,
          retiredByLadder: {},
        });
      },
      sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
    } as unknown as serverArena.Client;
    const ladderSnap: coordinator.LadderSnapshot = {
      id: 'gen9customgame',
      slot: 'rand',
      format: 'gen9randombattle',
      team: 'random',
      status: 'active',
      min: 2,
      entries: [],
      pairAggregates: [],
    };
    const coord = new coordinator.Coordinator({
      client: fakeClient,
      stateDb,
      rootDir,
      devMode: true,
      recyclePodmanVm: () => {
        events.push('recycle');
      },
    });
    try {
      const count = await coord.processPendingSubmissions(
        new Map([['gen9customgame', ladderSnap]])
      );
      expect(count).toBe(1);
      expect(events).toEqual(['status:staged', 'recycle']);
    } finally {
      Object.defineProperty(packages, 'pullAndVerifyOciImage', origPullDesc);
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      stateDb.close();
    }
  });

  test('processPendingSubmissions omits diagnostic-live done when status report succeeds',
    async () => {
      const events: string[] = [];
      const rootDir = path.join(tmpDir, 'smoke-diag-done-order');
      const stateDb = new arenaDb.Database(':memory:');
      const fakeResult: arbiter.ArenaGameResult = {
        outcome: 'W',
        winner: 'p1',
        turns: 1,
        endReason: 'win',
        omniscientLog: '|turn|1\n|win|Agent A\n',
        p1: {
          bankSeconds: 120,
          peakRam: 128,
          initMillis: 50,
          lastTurnMillis: 10,
          meanTurnMillis: 10,
        },
        p2: {
          bankSeconds: 120,
          peakRam: 64,
          initMillis: 40,
          lastTurnMillis: 10,
          meanTurnMillis: 10,
        },
        games: [],
      };
      const origPullDesc = Object.getOwnPropertyDescriptor(packages, 'pullAndVerifyOciImage')!;
      const origRunDesc = Object.getOwnPropertyDescriptor(
        arbiter.TimeSlicedArenaGame.prototype,
        'run'
      )!;
      try {
        Object.defineProperty(packages, 'pullAndVerifyOciImage', {
          configurable: true,
          enumerable: true,
          get: () => (): packages.UnpackResult => ({sha256: 'b'.repeat(64), unpackedBytes: 2048}),
        });
        Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
          ...origRunDesc,
          value: () => Promise.resolve(fakeResult),
        });
        const fakeClient = {
          getPendingSubmissions: () => Promise.resolve({
            ladders: [],
            submissions: [{
              versionId: 101,
              agentId: 1,
              agentSlug: 'foul-play',
              agentName: 'Foul Play',
              version: '4.1.0',
              package: 'oci' as const,
              url: 'ghcr.io/pmariglia/foul-play:4.1.0',
              sha256: 'b'.repeat(64),
              ladders: ['gen9customgame'],
              tournaments: [],
              teamsByLadder: {},
            }],
          }),
          sendDiagnosticLive: (payload: serverArena.DiagnosticLivePayload) => {
            events.push('done' in payload ? 'diag:done' : 'diag:frame');
            return Promise.resolve({ok: true as const});
          },
          reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
            events.push(`status:${payload.smokeStatus}`);
            return Promise.resolve({
              ok: true as const,
              versionId: payload.versionId,
              smokeStatus: payload.smokeStatus,
              retiredByLadder: {},
            });
          },
          sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
        } as unknown as serverArena.Client;
        const ladderSnap: coordinator.LadderSnapshot = {
          id: 'gen9customgame',
          slot: 'rand',
          format: 'gen9randombattle',
          team: 'random',
          status: 'active',
          min: 2,
          entries: [],
          pairAggregates: [],
        };
        const coord = new coordinator.Coordinator({
          client: fakeClient,
          stateDb,
          rootDir,
          devMode: true,
          recyclePodmanVm: () => undefined,
        });
        expect(await coord.processPendingSubmissions(new Map([['gen9customgame', ladderSnap]])))
          .toBe(1);
        expect(events).toEqual(['status:staged']);
      } finally {
        Object.defineProperty(packages, 'pullAndVerifyOciImage', origPullDesc);
        Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
        stateDb.close();
      }
    });

  test('processPendingSubmissions sends diagnostic-live done on outbox fallback', async () => {
    const events: string[] = [];
    const rootDir = path.join(tmpDir, 'smoke-diag-done-outbox');
    const stateDb = new arenaDb.Database(':memory:');
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 1,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {bankSeconds: 120, peakRam: 128, initMillis: 50, lastTurnMillis: 10, meanTurnMillis: 10},
      p2: {bankSeconds: 120, peakRam: 64, initMillis: 40, lastTurnMillis: 10, meanTurnMillis: 10},
      games: [],
    };
    const origPullDesc = Object.getOwnPropertyDescriptor(packages, 'pullAndVerifyOciImage')!;
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    const origWarn = console.warn;
    try {
      console.warn = () => undefined;
      Object.defineProperty(packages, 'pullAndVerifyOciImage', {
        configurable: true,
        enumerable: true,
        get: () => (): packages.UnpackResult => ({sha256: 'c'.repeat(64), unpackedBytes: 2048}),
      });
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
        ...origRunDesc,
        value: () => Promise.resolve(fakeResult),
      });
      const fakeClient = {
        getPendingSubmissions: () => Promise.resolve({
          ladders: [],
          submissions: [{
            versionId: 102,
            agentId: 1,
            agentSlug: 'foul-play',
            agentName: 'Foul Play',
            version: '4.2.0',
            package: 'oci' as const,
            url: 'ghcr.io/pmariglia/foul-play:4.2.0',
            sha256: 'c'.repeat(64),
            ladders: ['gen9customgame'],
            tournaments: [],
            teamsByLadder: {},
          }],
        }),
        sendDiagnosticLive: (payload: serverArena.DiagnosticLivePayload) => {
          events.push('done' in payload ? 'diag:done' : 'diag:frame');
          return Promise.resolve({ok: true as const});
        },
        reportSubmissionStatus: () => {
          events.push('status:fail');
          return Promise.reject(new Error('network unavailable'));
        },
        sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
      } as unknown as serverArena.Client;
      const ladderSnap: coordinator.LadderSnapshot = {
        id: 'gen9customgame',
        slot: 'rand',
        format: 'gen9randombattle',
        team: 'random',
        status: 'active',
        min: 2,
        entries: [],
        pairAggregates: [],
      };
      const coord = new coordinator.Coordinator({
        client: fakeClient,
        stateDb,
        rootDir,
        devMode: true,
        recyclePodmanVm: () => undefined,
      });
      expect(await coord.processPendingSubmissions(new Map([['gen9customgame', ladderSnap]])))
        .toBe(1);
      expect(events).toEqual(['status:fail', 'diag:done']);
    } finally {
      console.warn = origWarn;
      Object.defineProperty(packages, 'pullAndVerifyOciImage', origPullDesc);
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      stateDb.close();
    }
  });

  test('recyclePodmanVm returns error when launchctl kickstart fails', async () => {
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res = await coordinator.recyclePodmanVm({
        exec: file => file === 'sudo'
          ? Promise.reject(new Error('launchctl failed'))
          : Promise.resolve(),
        sleep: () => Promise.resolve(),
      });
      expect(res).toEqual({ok: false, error: 'launchctl kickstart failed: launchctl failed'});
    } finally {
      console.error = origError;
    }
  });

  test('recyclePodmanVm returns error when readiness poll times out', async () => {
    let fakeNow = 1_000;
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res = await coordinator.recyclePodmanVm({
        exec: (file, args) => file === 'podman' && args[0] === 'info'
          ? Promise.reject(new Error('socket not ready'))
          : Promise.resolve(),
        now: () => fakeNow,
        sleep: millis => {
          fakeNow += millis;
          return Promise.resolve();
        },
        readyTimeoutMillis: 1_000,
        readyPollMillis: 500,
      });
      expect(res).toEqual({
        ok: false,
        error: 'Timed out waiting for Podman VM API socket after recycle',
      });
    } finally {
      console.error = origError;
    }
  });

  test('playNextScheduledMatch alerts on Podman recycle failure then resolves', async () => {
    const results: coordinator.PodmanRecycleResult[] = [
      {ok: false, error: 'socket timeout'},
      {ok: true},
    ];
    const h = createMockCoordHarness('recycle-alert', {
      recyclePodmanVm: () => results.shift(),
    });
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 1,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 120,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 120,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      value: () => Promise.resolve(fakeResult),
    });
    try {
      h.stateDb.upsertLocalAgent({
        versionId: 30,
        agentId: 1,
        slug: 'foul-play',
        version: '3.0.0',
        mode: 'container',
        target: 'foul-play-3.0.0-v30',
        residency: 'hot',
        unpackedBytes: 1024,
      });
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(h.alerts).toEqual([{
        key: 'podman-recycle',
        message: 'Podman VM recycle failed on Arena runner',
        detail: 'socket timeout',
      }]);

      await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(h.alerts[1]).toEqual({
        key: 'podman-recycle',
        message: 'Podman VM recycle recovered on Arena runner',
        resolved: true,
      });
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('wires pools L1/L2/L3 balance snapshot into sampleMatchTeams', async () => {
    const h = createMockCoordHarness('pools-balance');
    const makeTeam = (prefix: string) =>
      Array.from({length: 6}, (_, s) => `${prefix}${s}|||overgrow|tackle|||||||50|`).join(']');
    const a1Low = makeTeam('A1Low');
    const a1High = makeTeam('A1High');
    const a2Team = makeTeam('A2Team');
    const a3Low = makeTeam('A3Low');
    const a3High = makeTeam('A3High');
    const a4Team = makeTeam('A4Team');

    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 1,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 50,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 50,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      value: () => Promise.resolve(fakeResult),
    });
    try {
      // Only v30 (agent 1) and v31 (agent 1, challenger) are installed locally, so the scheduler
      // schedules an intra-project (sameAgent) pools match where L2 picks top-2 third parties
      // (agents 3 and 4) and L3 picks agent 3's least-used team (a3Low, uses=0 vs a3High, uses=5).
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 31, agentId: 1, slug: 'foul-play', version: '3.1.0'});
      const poolsSnap: coordinator.LadderSnapshot = {
        id: 'gen9championsvgc2026regmc',
        slot: 'vgc',
        format: 'gen9championsvgc2026regmc',
        team: 'pools',
        min: 4,
        status: 'active',
        entries: [
          {
            versionId: 30,
            agentId: 1,
            agentSlug: 'foul-play',
            agentName: 'Foul Play',
            version: '3.0.0',
            matches: 5,
            elo: 1500,
            se: 80,
            role: 'champion',
          },
          {
            versionId: 31,
            agentId: 1,
            agentSlug: 'foul-play',
            agentName: 'Foul Play',
            version: '3.1.0',
            matches: 0,
            elo: 1500,
            se: 120,
            role: 'challenger',
          },
        ],
        pairAggregates: [],
        roster: [
          {agentId: 1, agentName: 'Foul Play', teams: [a1Low, a1High], teamUses: [0, 3]},
          {agentId: 2, agentName: 'Beta', teams: [a2Team], teamUses: [0]},
          {agentId: 3, agentName: 'Gamma', teams: [a3Low, a3High], teamUses: [0, 5]},
          {agentId: 4, agentName: 'Delta', teams: [a4Team], teamUses: [0]},
        ],
        poolExposure: {
          byVersion: {
            30: {2: -3, 3: 4, 4: 3},
            31: {2: -3, 3: 4, 4: 3},
          },
          byRoster: {2: -2, 3: 2, 4: 2},
        },
      };

      await h.coord.executeMirrorPair(poolsSnap, poolsSnap.entries[0], poolsSnap.entries[1]);
      expect(h.completedMatches).toHaveLength(1);
      const {p1TeamLabel, p2TeamLabel} = h.completedMatches[0].match;
      expect([p1TeamLabel, p2TeamLabel].sort()).toEqual(
        [serverTeams.hashTeam(a3Low), serverTeams.hashTeam(a4Team)].sort()
      );
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  async function runScheduledMatchWithFakeTurn(prefix: string, emitMidTurnInfo = false) {
    const h = createMockCoordHarness(prefix);
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 2,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 50,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 50,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      value(this: {onTurn?: (info: unknown) => Promise<void> | void}) {
        const baseTurn = {
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: 1_760_000_000,
          turnBudgetSeconds: 60,
          incrementSeconds: 10,
          omniscientLog: '|turn|1\n',
          p1: {bankSeconds: 50, lastTurnMillis: 10, meanTurnMillis: 10, ram: 128},
          p2: {bankSeconds: 50, lastTurnMillis: 10, meanTurnMillis: 10, ram: 64},
        };
        const p1 = this.onTurn?.(baseTurn);
        const p2 = emitMidTurnInfo
          ? this.onTurn?.({
            ...baseTurn,
            midTurnInfo: true,
            p1: {...baseTurn.p1, info: {win: 0.55}},
          })
          : undefined;
        return Promise.all([p1, p2]).then(() => fakeResult);
      },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
      await h.coord.playNextScheduledMatch([h.ladderSnap]);
      return {
        snap: h.coord.getSchedulerSnapshot(),
        heartbeats: h.heartbeats,
        ladderId: h.ladderSnap.id,
      };
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  }

  test('attaches pick breakdown onto scheduled match heartbeats', async () => {
    const {heartbeats} = await runScheduledMatchWithFakeTurn('pick-breakdown');
    const hbWithPick = heartbeats.find(
      (hb): hb is serverArena.LiveMatch => 'pick' in hb && hb.pick !== undefined
    );
    expect(hbWithPick).toBeDefined();
    expect(hbWithPick!.pick!.score).toBeGreaterThan(0);
    expect(hbWithPick!.pick!.residency).toBeCloseTo(1.15, 6);
  });

  test('attaches scheduler snapshot onto turn-boundary match heartbeats', async () => {
    const {snap, heartbeats, ladderId} = await runScheduledMatchWithFakeTurn('scheduler-hb');
    expect(snap.globalMatchCount).toBe(1);
    expect(snap.lastMatchByLadder[ladderId]).toBe(1);
    expect(snap.hotVersionIds).toEqual(expect.arrayContaining([25, 30]));
    expect(snap.unavailableVersionIds).toEqual([]);

    const hbWithSched = heartbeats.find(
      (hb): hb is serverArena.LiveMatch & {scheduler?: serverArena.SchedulerSnapshot} =>
        'scheduler' in hb && hb.scheduler !== undefined
    );
    expect(hbWithSched).toBeDefined();
    expect(hbWithSched!.scheduler!.hotVersionIds).toEqual(expect.arrayContaining([25, 30]));
  });

  test('omits scheduler snapshot from mid-turn /info heartbeats', async () => {
    const {heartbeats} = await runScheduledMatchWithFakeTurn('scheduler-midturn', true);
    const infoHb = heartbeats.find(
      (hb): hb is serverArena.LiveMatch & {scheduler?: serverArena.SchedulerSnapshot} =>
        'p1' in hb && hb.p1.info !== undefined
    );
    expect(infoHb).toBeDefined();
    expect(infoHb!.scheduler).toBeUndefined();
  });

  test('getSchedulerSnapshot reads persisted ladder_counters before first scheduling pass', () => {
    const h = createMockCoordHarness('scheduler-startup');
    try {
      h.stateDb.nextMatchSequence('gen1ou20261109');
      h.stateDb.nextMatchSequence('gen9vgc20261109');
      h.stateDb.nextMatchSequence('gen1ou20261109');

      const snap = h.coord.getSchedulerSnapshot();
      expect(snap.globalMatchCount).toBe(3);
      expect(snap.lastMatchByLadder).toEqual({
        gen1ou20261109: 3,
        gen9vgc20261109: 2,
      });
    } finally {
      h.stateDb.close();
    }
  });

  test('getSchedulerSnapshot drops newly resident version from unavailableVersionIds', async () => {
    const h = createMockCoordHarness('scheduler-resident');
    try {
      // First scheduling pass sees version 30 missing locally -> records it in lastUnavailable.
      await h.coord.playNextScheduledMatch([h.ladderSnap]);
      expect(h.coord.getSchedulerSnapshot().unavailableVersionIds).toContain(30);

      // Version 30 is installed hot before another scheduling pass runs.
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      const snap = h.coord.getSchedulerSnapshot();
      expect(snap.hotVersionIds).toContain(30);
      expect(snap.unavailableVersionIds).not.toContain(30);
    } finally {
      h.stateDb.close();
    }
  });

  test('playNextScheduledMatch restricts scheduling to 100%-weighted ladder', async () => {
    const h = createMockCoordHarness('weighted-100-ladder');
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 2,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 50,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 50,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      configurable: true,
      writable: true,
      value() { return Promise.resolve(fakeResult); },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
      const otherLadder: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        id: 'gen9ou20261109',
        slot: 'sv',
        status: 'settling',
        matchmakingWeight: 100,
      };
      const played = await h.coord.playNextScheduledMatch(
        [h.ladderSnap, otherLadder],
        [],
        {globalMatchCount: 0, ladderWeightEpoch: 0}
      );
      expect(played?.ladderId).toBe(otherLadder.id);
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('playNextScheduledMatch pauses when 100%-weighted ladder is unschedulable',
    async () => {
      const h = createMockCoordHarness('weighted-100-unschedulable');
      try {
        installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
        installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
        const emptyWeighted: coordinator.LadderSnapshot = {
          ...h.ladderSnap,
          id: 'gen9ou20261109',
          slot: 'sv',
          matchmakingWeight: 100,
          entries: [],
        };
        const played = await h.coord.playNextScheduledMatch(
          [h.ladderSnap, emptyWeighted],
          [],
          {globalMatchCount: 0, ladderWeightEpoch: 0}
        );
        expect(played).toBeUndefined();
      } finally {
        h.stateDb.close();
      }
    });

  test('playNextScheduledMatch skips 0%-paused ladders in favor of normal pool', async () => {
    const h = createMockCoordHarness('weighted-0-paused');
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    const fakeResult: arbiter.ArenaGameResult = {
      outcome: 'W',
      winner: 'p1',
      turns: 2,
      endReason: 'win',
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {
        bankSeconds: 50,
        peakRam: 128,
        initMillis: 50,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      p2: {
        bankSeconds: 50,
        peakRam: 64,
        initMillis: 40,
        lastTurnMillis: 10,
        meanTurnMillis: 10,
      },
      games: [],
    };
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      configurable: true,
      writable: true,
      value() { return Promise.resolve(fakeResult); },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});
      const pausedLadder: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        matchmakingWeight: 0,
      };
      const activeLadder: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        id: 'gen9ou20261109',
        slot: 'sv',
      };
      const played = await h.coord.playNextScheduledMatch(
        [pausedLadder, activeLadder],
        [],
        {globalMatchCount: 0, ladderWeightEpoch: 0}
      );
      expect(played?.ladderId).toBe(activeLadder.id);
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('swapWinHistory flips multi-metric telemetry across Game 2 seats', () => {
    expect(coordinator.swapWinHistory([
      {
        turn: 1,
        p1: 0.62,
        p2: 0.38,
        p1Depth: 7,
        p2Depth: 5,
        p1Nodes: 15000,
        p2Nodes: 9000,
        p1Nps: 80000,
        p2Nps: 45000,
      },
      {turn: 2, p1Depth: 8, p2Nodes: 11000},
    ])).toEqual([
      {
        turn: 1,
        p1: 0.38,
        p2: 0.62,
        p1Depth: 5,
        p2Depth: 7,
        p1Nodes: 9000,
        p2Nodes: 15000,
        p1Nps: 45000,
        p2Nps: 80000,
      },
      {turn: 2, p2Depth: 8, p1Nodes: 11000},
    ]);
  });

  test('loadHarvestedTeamsForLadder revalidates via ETag to pick up updated pools', async () => {
    const h = createMockCoordHarness('harvested-etag');
    try {
      const seenEtags: Array<string | undefined> = [];
      let currentTeams = [TEAM_ONE, TEAM_TWO];
      const teamThree = 'Gengar|||CursedBody|ShadowBall|||||||50|';
      const internal = h.coord as unknown as {
        client: {
          getLadderTeams: (ladderId: string, ifNoneMatch?: string) => Promise<{
            ladderId: string;
            format: string;
            count: number;
            sha256: string;
            teams: string[];
            notModified?: boolean;
          }>;
        };
        loadHarvestedTeamsForLadder(
          ladderId: string,
          format: string
        ): Promise<Array<{packed: string}>>;
      };
      internal.client.getLadderTeams = (ladderId, ifNoneMatch) => {
        seenEtags.push(ifNoneMatch);
        const digest = crypto.createHash('sha256').update(currentTeams.join('\n')).digest('hex');
        if (ifNoneMatch === `"${digest}"`) {
          return Promise.resolve({
            ladderId,
            format: '',
            count: 0,
            sha256: '',
            teams: [],
            notModified: true,
          });
        }
        return Promise.resolve({
          ladderId,
          format: 'gen9customgame',
          count: currentTeams.length,
          sha256: digest,
          teams: currentTeams,
        });
      };

      const first = await internal.loadHarvestedTeamsForLadder('gen9customgame', 'gen9customgame');
      expect(first).toHaveLength(2);
      expect(seenEtags[0]).toBeUndefined();

      const second = await internal.loadHarvestedTeamsForLadder('gen9customgame', 'gen9customgame');
      expect(second).toBe(first);
      expect(seenEtags[1]).toMatch(/^"[a-f0-9]{64}"$/);

      currentTeams = [TEAM_ONE, TEAM_TWO, teamThree];
      const third = await internal.loadHarvestedTeamsForLadder('gen9customgame', 'gen9customgame');
      expect(third).toHaveLength(3);
      expect(seenEtags[2]).toBe(seenEtags[1]);
    } finally {
      h.stateDb.close();
    }
  });

  test('smoke-tests byot ladders with single-game /utm self-play', async () => {
    const rootDir = path.join(tmpDir, 'agent-smoke');
    const stateDb = new arenaDb.Database(':memory:');
    const agentSrcDir = path.join(tmpDir, 'agent-smoke-src');
    fs.mkdirSync(agentSrcDir, {recursive: true});
    const runPath = path.join(agentSrcDir, 'run');
    const legalTeam = 'Garchomp|||RoughSkin|Outrage,SwordsDance|Adamant|,252,,,,252|||||';
    fs.writeFileSync(
      runPath,
      [
        `#!${process.execPath}`,
        'const rl = require("readline").createInterface({input: process.stdin});',
        `process.stdout.write("/utm ${legalTeam}\\n");`,
        'rl.on("line", line => {',
        '  if (!line.startsWith("|request|")) return;',
        '  const req = JSON.parse(line.slice(9));',
        '  if (req.wait) return;',
        '  process.stdout.write((req.teamPreview ? "team 1" : "move 1") + "\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );
    const tarPath = path.join(tmpDir, 'agent-smoke.tar.gz');
    execFileSync('tar', ['-czf', tarPath, '-C', agentSrcDir, 'run']);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');

    const statuses: serverArena.SubmissionStatusPayload[] = [];
    const origDownloadDesc = Object.getOwnPropertyDescriptor(packages, 'downloadAndUnpackBundle')!;
    Object.defineProperty(packages, 'downloadAndUnpackBundle', {
      configurable: true,
      enumerable: true,
      get: () => (opts: {agentTargetId: string; dirs: packages.Dirs}) => {
        const dest = path.join(opts.dirs.agents, opts.agentTargetId);
        fs.mkdirSync(dest, {recursive: true});
        fs.copyFileSync(runPath, path.join(dest, 'run'));
        fs.chmodSync(path.join(dest, 'run'), 0o755);
        return Promise.resolve({sha256: sha, unpackedBytes: 1024});
      },
    });
    const agentLadder: coordinator.LadderSnapshot = {
      id: 'gen9ou-agent-bo3',
      slot: 'vgc',
      format: 'gen9ou',
      team: 'byot',
      status: 'active',
      min: 2,
      entries: [],
      pairAggregates: [],
    };
    const fakeClient = {
      getPendingSubmissions: () => Promise.resolve({
        ladders: [{
          id: agentLadder.id,
          slot: 'vgc' as const,
          name: 'VGC',
          format: agentLadder.format,
          team: 'byot' as const,
          min: 2,
          status: 'active' as const,
        }],
        submissions: [{
          versionId: 501,
          agentId: 10,
          agentSlug: 'bo3-agent',
          agentName: 'Bo3 Agent',
          version: '1.0.0',
          package: 'bundle' as const,
          url: 'https://github.com/pkmn/bo3-agent.tar.gz',
          sha256: sha,
          ladders: [agentLadder.id],
          tournaments: [],
          teamsByLadder: {},
        }],
      }),
      reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
        statuses.push(payload);
        return Promise.resolve({
          ok: true as const,
          versionId: payload.versionId,
          smokeStatus: payload.smokeStatus,
          retiredByLadder: {},
        });
      },
      sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
    } as unknown as serverArena.Client;
    const coord = new coordinator.Coordinator({
      client: fakeClient,
      stateDb,
      rootDir,
      devMode: true,
    });
    try {
      expect(await coord.processPendingSubmissions(new Map([[agentLadder.id, agentLadder]])))
        .toBe(1);
      expect(statuses).toHaveLength(1);
      expect(statuses[0].smokeStatus).toBe('staged');
      expect(statuses[0].diagnostics?.[0].battleLog).toContain('|win|');
    } finally {
      Object.defineProperty(packages, 'downloadAndUnpackBundle', origDownloadDesc);
      stateDb.close();
    }
  });

  test('plays scheduled byot Bo3 match with stacked summaries plus archived a/b/c logs',
    async () => {
      const h = createMockCoordHarness('agent-bo3-match');
      const bo3Ladder: coordinator.LadderSnapshot = {
        ...h.ladderSnap,
        id: 'gen9championsvgc2026regmdbo3',
        slot: 'vgc',
        format: 'gen9championsvgc2026regmdbo3',
        team: 'byot',
        status: 'active',
        min: 2,
      };
      const mkGameRes = (
        gameNumber: number,
        outcome: 'W' | 'L'
      ): arbiter.ArenaSeriesGameResult => ({
        gameNumber,
        seed: engine.deriveGameSeed('1,2,3,4', gameNumber),
        winner: outcome === 'W' ? 'p1' : 'p2',
        outcome,
        turns: 6 + gameNumber,
        endReason: 'win',
        durationMillis: 15_000,
        omniscientLog: `|turn|1\n|win|${outcome === 'W' ? 'Agent A' : 'Agent B'}\n`,
        p1: {
          teamPacked: TEAM_ONE,
          bankSeconds: 120,
          peakRam: 256,
          initMillis: gameNumber === 1 ? 800 : 0,
          teamPreviewMillis: 250,
          lastTurnMillis: 90,
          meanTurnMillis: 100,
        },
        p2: {
          teamPacked: TEAM_TWO,
          bankSeconds: 115,
          peakRam: 300,
          initMillis: gameNumber === 1 ? 700 : 0,
          teamPreviewMillis: 220,
          lastTurnMillis: 110,
          meanTurnMillis: 120,
        },
      });
      const seriesGames = [mkGameRes(1, 'W'), mkGameRes(2, 'L'), mkGameRes(3, 'W')];
      const fakeSeriesResult: arbiter.ArenaGameResult = {
        winner: 'p1',
        outcome: 'W',
        turns: 24,
        endReason: 'win',
        omniscientLog: seriesGames[0].omniscientLog,
        p1: seriesGames[0].p1,
        p2: seriesGames[0].p2,
        games: seriesGames,
      };
      const origRunDesc = Object.getOwnPropertyDescriptor(
        arbiter.TimeSlicedArenaGame.prototype,
        'run'
      )!;
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
        ...origRunDesc,
        async value(this: {
          onTurn?: (info: arbiter.TurnHeartbeatInfo) => Promise<void> | void;
          onGameEnd?: (game: arbiter.ArenaSeriesGameResult) => Promise<void> | void;
        }) {
          for (const g of seriesGames) {
            await this.onTurn?.({
              game: g.gameNumber,
              bestOf: 3,
              phase: 'battle',
              turn: 1,
              activeSlot: 'p1',
              turnStartedAt: 1_760_000_000 + g.gameNumber * 30,
              turnBudgetSeconds: 55,
              incrementSeconds: 0,
              omniscientLog: '|turn|1\n',
              p1: {bankSeconds: 120, lastTurnMillis: 90, meanTurnMillis: 100, ram: 256},
              p2: {bankSeconds: 115, lastTurnMillis: 110, meanTurnMillis: 120, ram: 300},
            });
            await this.onGameEnd?.(g);
          }
          return fakeSeriesResult;
        },
      });
      try {
        installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
        installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

        const played = await h.coord.playNextScheduledMatch([bo3Ladder]);
        expect(played?.ladderId).toBe(bo3Ladder.id);
        expect(h.completedMatches).toHaveLength(1);
        const sent = h.completedMatches[0];
        expect(sent.match.outcome).toBe('W');
        expect(sent.match.category).toBe('WLW');
        expect(sent.match.games).toHaveLength(3);
        expect(sent.logs).toHaveLength(3);

        const g3Beat = h.heartbeats.find(
          (hb): hb is serverArena.LiveMatchInput => !('idle' in hb) && hb.game === 3
        );
        expect(g3Beat?.bestOf).toBe(3);
        expect(g3Beat?.swapped).toBe(false);
        expect(g3Beat?.summaries).toHaveLength(2);
        expect(g3Beat?.summaries?.[0].winnerSlot).toBe('p1');
        expect(g3Beat?.summaries?.[1].winnerSlot).toBe('p2');

        const logsLadderDir = path.join(h.dirs.logs, bo3Ladder.id);
        const dayDir = fs.readdirSync(logsLadderDir).find(d => /^\d{4}-\d{2}-\d{2}$/.test(d))!;
        const files = fs.readdirSync(path.join(logsLadderDir, dayDir))
          .filter(f => f.endsWith('.log.json'))
          .sort();
        expect(files).toHaveLength(3);
        expect(files.map(f => f.slice(-10))).toEqual(['a.log.json', 'b.log.json', 'c.log.json']);
      } finally {
        Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
        h.stateDb.close();
      }
    });

  test('aborts interrupted byot Bo3 match checkpoint on daemon restart', async () => {
    const h = createMockCoordHarness('agent-bo3-abort');
    try {
      h.stateDb.createMatchCheckpoint({
        id: 'gen9championsvgc2026regmdbo3-0000001',
        ladderId: 'gen9championsvgc2026regmdbo3',
        format: 'gen9championsvgc2026regmdbo3',
        version: '0.11.0',
        teamMode: 'byot',
        p1: {
          versionId: 30, agentId: 1, slug: 'foul-play', name: 'Foul Play',
          version: '3.0.0', mode: 'native', target: 'foul-play-3.0.0-v30', teamPacked: '',
        },
        p2: {
          versionId: 25, agentId: 2, slug: 'pokechamp', name: 'PokeChamp',
          version: '1.0.0', mode: 'native', target: 'pokechamp-1.0.0-v25', teamPacked: '',
        },
        seed: '1,2,3,4',
        startedAt: 1000,
      });

      const recovered = await h.coord.recoverIncompleteMatches();
      expect(recovered.aborted).toEqual(['gen9championsvgc2026regmdbo3-0000001']);
      expect(recovered.resumed).toEqual([]);
      expect(h.stateDb.getMatchCheckpoint('gen9championsvgc2026regmdbo3-0000001')?.status)
        .toBe('aborted');
    } finally {
      h.stateDb.close();
    }
  });

  test('runs separate smoke tests for ladders sharing format with different team modes',
    async () => {
      const rootDir = path.join(tmpDir, 'team-mode-dedup-smoke');
      const stateDb = new arenaDb.Database(':memory:');
      const agentSrcDir = path.join(tmpDir, 'team-mode-dedup-src');
      fs.mkdirSync(agentSrcDir, {recursive: true});
      const runPath = path.join(agentSrcDir, 'run');
      // Only speaks `/ready` (valid for harvested, illegal for byot).
      fs.writeFileSync(
        runPath,
        [
          `#!${process.execPath}`,
          'const rl = require("readline").createInterface({input: process.stdin});',
          'process.stdout.write("/ready\\n");',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const req = JSON.parse(line.slice(9));',
          '  if (req.wait) return;',
          '  process.stdout.write((req.teamPreview ? "team 1" : "move 1") + "\\n");',
          '});',
        ].join('\n'),
        {mode: 0o755}
      );
      const tarPath = path.join(tmpDir, 'team-mode-dedup.tar.gz');
      execFileSync('tar', ['-czf', tarPath, '-C', agentSrcDir, 'run']);
      const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');

      const statuses: serverArena.SubmissionStatusPayload[] = [];
      const seenSelfProvided: boolean[] = [];
      const origDownloadDesc = Object.getOwnPropertyDescriptor(
        packages,
        'downloadAndUnpackBundle'
      )!;
      const origRunDesc = Object.getOwnPropertyDescriptor(
        arbiter.TimeSlicedArenaGame.prototype,
        'run'
      )!;
      Object.defineProperty(packages, 'downloadAndUnpackBundle', {
        configurable: true,
        enumerable: true,
        get: () => (opts: {agentTargetId: string; dirs: packages.Dirs}) => {
          const dest = path.join(opts.dirs.agents, opts.agentTargetId);
          fs.mkdirSync(dest, {recursive: true});
          fs.copyFileSync(runPath, path.join(dest, 'run'));
          fs.chmodSync(path.join(dest, 'run'), 0o755);
          return Promise.resolve({sha256: sha, unpackedBytes: 1024});
        },
      });
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
        ...origRunDesc,
        value(this: {selfProvidedTeam: boolean}) {
          seenSelfProvided.push(this.selfProvidedTeam);
          const game: arbiter.ArenaSeriesGameResult = {
            gameNumber: 1,
            seed: '1,2,3,4',
            winner: 'p1',
            outcome: 'W',
            turns: 2,
            endReason: 'win',
            durationMillis: 100,
            omniscientLog: '|turn|1\n|win|Agent A\n',
            p1: {bankSeconds: 150, peakRam: 128, initMillis: 50, meanTurnMillis: 10,
              lastTurnMillis: 10},
            p2: {bankSeconds: 150, peakRam: 128, initMillis: 50, meanTurnMillis: 10,
              lastTurnMillis: 10},
          };
          return Promise.resolve({
            winner: game.winner,
            outcome: game.outcome,
            turns: game.turns,
            endReason: game.endReason,
            omniscientLog: game.omniscientLog,
            p1: game.p1,
            p2: game.p2,
            games: [game],
          });
        },
      });
      const harvestedLadder: coordinator.LadderSnapshot = {
        id: 'gen9ou-harvested',
        slot: 'sv',
        format: 'gen9ou',
        team: 'harvested',
        status: 'active',
        min: 2,
        entries: [],
        pairAggregates: [],
      };
      const byotLadder: coordinator.LadderSnapshot = {
        id: 'gen9ou-byot',
        slot: 'sv',
        format: 'gen9ou',
        team: 'byot',
        status: 'active',
        min: 2,
        entries: [],
        pairAggregates: [],
      };
      const fakeClient = {
        getPendingSubmissions: () => Promise.resolve({
          ladders: [
            {
              id: harvestedLadder.id,
              slot: 'sv' as const,
              name: 'SV',
              format: 'gen9ou',
              team: 'harvested' as const,
              min: 2,
              status: 'active' as const,
              smokeTeams: [TEAM_ONE, TEAM_TWO] as [string, string],
            },
            {
              id: byotLadder.id,
              slot: 'sv' as const,
              name: 'SV BYOT',
              format: 'gen9ou',
              team: 'byot' as const,
              min: 2,
              status: 'active' as const,
            },
          ],
          submissions: [{
            versionId: 502,
            agentId: 11,
            agentSlug: 'dual-agent',
            agentName: 'Dual Agent',
            version: '1.0.0',
            package: 'bundle' as const,
            url: 'https://github.com/pkmn/dual-agent.tar.gz',
            sha256: sha,
            ladders: [harvestedLadder.id, byotLadder.id],
            tournaments: [],
            teamsByLadder: {},
          }],
        }),
        reportSubmissionStatus: (payload: serverArena.SubmissionStatusPayload) => {
          statuses.push(payload);
          return Promise.resolve({
            ok: true as const,
            versionId: payload.versionId,
            smokeStatus: payload.smokeStatus,
            retiredByLadder: {},
          });
        },
        sendHeartbeat: () => Promise.resolve({ok: true as const, updatedAt: 0}),
      } as unknown as serverArena.Client;
      const coord = new coordinator.Coordinator({
        client: fakeClient,
        stateDb,
        rootDir,
        devMode: true,
        maxTurns: 20,
      });
      try {
        await coord.processPendingSubmissions(new Map([
          [harvestedLadder.id, harvestedLadder],
          [byotLadder.id, byotLadder],
        ]));
        expect(seenSelfProvided).toEqual([false, true]);
        expect(statuses[0].diagnostics).toHaveLength(2);
      } finally {
        Object.defineProperty(packages, 'downloadAndUnpackBundle', origDownloadDesc);
        Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
        stateDb.close();
      }
    });

  test('defers Bo3 archive log writes so infra-void aborts leave no orphaned logs', async () => {
    const h = createMockCoordHarness('byot-bo3-void-no-orphan');
    const bo3Ladder: coordinator.LadderSnapshot = {
      ...h.ladderSnap,
      id: 'gen9championsvgc2026regmdbo3',
      slot: 'vgc',
      format: 'gen9championsvgc2026regmdbo3',
      team: 'byot',
      status: 'active',
      min: 2,
    };
    const g1: arbiter.ArenaSeriesGameResult = {
      gameNumber: 1,
      seed: '1,2,3,4',
      winner: 'p1',
      outcome: 'W',
      turns: 7,
      endReason: 'win',
      durationMillis: 12_000,
      omniscientLog: '|turn|1\n|win|Agent A\n',
      p1: {teamPacked: TEAM_ONE, bankSeconds: 120, peakRam: 256, initMillis: 500,
        lastTurnMillis: 80, meanTurnMillis: 90},
      p2: {teamPacked: TEAM_TWO, bankSeconds: 115, peakRam: 280, initMillis: 450,
        lastTurnMillis: 90, meanTurnMillis: 100},
    };
    const g2Void: arbiter.ArenaSeriesGameResult = {
      ...g1,
      gameNumber: 2,
      winner: 'tie',
      outcome: 'T',
      endReason: 'arena-error',
    };
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      async value(this: {
        onGameEnd?: (game: arbiter.ArenaSeriesGameResult) => Promise<void> | void;
      }) {
        await this.onGameEnd?.(g1);
        await this.onGameEnd?.(g2Void);
        return {
          winner: 'tie',
          outcome: 'T',
          turns: 14,
          endReason: 'arena-error',
          omniscientLog: g1.omniscientLog,
          p1: g1.p1,
          p2: g1.p2,
          games: [g1, g2Void],
        };
      },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      await h.coord.playNextScheduledMatch([bo3Ladder]);
      expect(h.completedMatches).toHaveLength(0);
      const logsLadderDir = path.join(h.dirs.logs, bo3Ladder.id);
      expect(fs.existsSync(logsLadderDir)).toBe(false);
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('completes byot Bo3 writing a/b/c logs with fixed-seat heartbeats', async () => {
    const h = createMockCoordHarness('byot-bo3-complete');
    const bo3Ladder: coordinator.LadderSnapshot = {
      ...h.ladderSnap,
      id: 'gen9championsvgc2026regmdbo3',
      slot: 'vgc',
      format: 'gen9championsvgc2026regmdbo3',
      team: 'byot',
      status: 'active',
      min: 2,
    };
    const mkGame = (
      gameNumber: number,
      outcome: 'W' | 'L',
      initMillis: number
    ): arbiter.ArenaSeriesGameResult => ({
      gameNumber,
      seed: `1,2,3,${gameNumber}`,
      winner: outcome === 'W' ? 'p1' : 'p2',
      outcome,
      turns: 7,
      endReason: 'win',
      durationMillis: 10_000,
      omniscientLog: `|turn|1\n|win|${outcome === 'W' ? 'Agent A' : 'Agent B'}\n`,
      p1: {teamPacked: TEAM_ONE, bankSeconds: 120, peakRam: 256, initMillis,
        lastTurnMillis: 80, meanTurnMillis: 90},
      p2: {teamPacked: TEAM_TWO, bankSeconds: 115, peakRam: 280, initMillis,
        lastTurnMillis: 90, meanTurnMillis: 100},
    });
    const g1 = mkGame(1, 'W', 500);
    const g2 = mkGame(2, 'L', 0);
    const g3 = mkGame(3, 'W', 0);
    const origRunDesc = Object.getOwnPropertyDescriptor(
      arbiter.TimeSlicedArenaGame.prototype,
      'run'
    )!;
    Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', {
      ...origRunDesc,
      async value(this: {
        onTurn?: (info: arbiter.TurnHeartbeatInfo) => Promise<void> | void;
        onGameEnd?: (game: arbiter.ArenaSeriesGameResult) => Promise<void> | void;
      }) {
        await this.onGameEnd?.(g1);
        await this.onTurn?.({
          game: 2,
          bestOf: 3,
          phase: 'battle',
          turn: 3,
          activeSlot: 'p1',
          turnStartedAt: 1000,
          turnBudgetSeconds: 55,
          incrementSeconds: 0,
          omniscientLog: '|turn|3\n',
          p1: {bankSeconds: 120, lastTurnMillis: 80, meanTurnMillis: 90, ram: 256},
          p2: {bankSeconds: 115, lastTurnMillis: 90, meanTurnMillis: 100, ram: 280},
        });
        await this.onGameEnd?.(g2);
        await this.onGameEnd?.(g3);
        return {
          winner: 'p1',
          outcome: 'W',
          turns: 21,
          endReason: 'win',
          omniscientLog: g3.omniscientLog,
          p1: g1.p1,
          p2: g1.p2,
          games: [g1, g2, g3],
        };
      },
    });
    try {
      installLocalAgent(h, {versionId: 30, agentId: 1, slug: 'foul-play', version: '3.0.0'});
      installLocalAgent(h, {versionId: 25, agentId: 2, slug: 'pokechamp', version: '1.0.0'});

      await h.coord.playNextScheduledMatch([bo3Ladder]);
      expect(h.completedMatches).toHaveLength(1);
      const completed = h.completedMatches[0];
      expect(completed.match.outcome).toBe('W');
      expect(completed.match.category).toBe('WLW');
      expect(completed.match.games).toHaveLength(3);
      expect(completed.logs).toHaveLength(3);
      const g2Hb = h.heartbeats.find(hb => !('idle' in hb) && hb.game === 2);
      expect(g2Hb && !('idle' in g2Hb) ? g2Hb.bestOf : undefined).toBe(3);
      expect(g2Hb && !('idle' in g2Hb) ? g2Hb.swapped : undefined).toBe(false);

      const dayDir = path.join(h.dirs.logs, bo3Ladder.id, new Date().toISOString().slice(0, 10));
      const files = fs.readdirSync(dayDir).sort();
      expect(files.map(f => f.slice(-10))).toEqual(['a.log.json', 'b.log.json', 'c.log.json']);
    } finally {
      Object.defineProperty(arbiter.TimeSlicedArenaGame.prototype, 'run', origRunDesc);
      h.stateDb.close();
    }
  });

  test('publishes byot archive only after settling ladder archives out-of-band', async () => {
    const h = createMockCoordHarness('byot-archive-lifecycle');
    try {
      const ladderId = 'gen9championsvgc2026regmebo3';
      const ladderDir = path.join(h.dirs.logs, ladderId);
      const today = new Date().toISOString().slice(0, 10);
      const todayDir = path.join(ladderDir, today);
      fs.mkdirSync(todayDir, {recursive: true});
      fs.writeFileSync(path.join(todayDir, 'bo3-1a.log.json'), '{"log":["|turn|1"]}\n');

      const activeSnap: coordinator.LadderSnapshot = {
        id: ladderId,
        slot: 'vgc',
        format: 'gen9championsvgc2026regmdbo3',
        team: 'byot',
        status: 'active',
        min: 2,
        entries: [],
        pairAggregates: [],
      };
      await h.coord.playNextScheduledMatch([activeSnap]);
      expect(h.uploadedArchives).toEqual([]);

      await h.coord.playNextScheduledMatch([{...activeSnap, status: 'settling'}]);
      expect(h.uploadedArchives).toEqual([]);

      await h.coord.playNextScheduledMatch([]);
      expect(h.uploadedArchives.map(u => u.ladderId)).toEqual([ladderId]);
    } finally {
      h.stateDb.close();
    }
  });
});
