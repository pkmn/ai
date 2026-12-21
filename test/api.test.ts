import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import polka from 'polka';

import {ALL_SLOTS, Database} from '../db';
import {HEADERS_TIMEOUT_MILLIS, KEEP_ALIVE_TIMEOUT_MILLIS, createServerApp} from '../server';
import {encryptSecret} from '../server/account';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as sim from '../server/sim';
import {renderMaintenancePage} from '../static/build';
import {hashTeam, root} from '../static/util';
import {extractGlobalCliFlags, generateValidHarvestedTeams} from '../tools/mock';
import {parseArgs, runPkmnCli} from '../tools/pkmn';

import {RBY_TEAM_ONE, RBY_TEAM_TWO, seedSampleTeams} from './arena-helpers';

const ARENA_SECRET = 'test-arena-bearer-secret';
const AUTH_CFG: auth.Config = {
  sessionSecret: 'test-arena-session-secret',
};

const PROJECTS_YAML = `
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
- name: Metamon
  active: 2026
  arena:
    owners:
      jake: jake.77777
`;

function syncQualifiedProjects(
  database: Database,
  avatarsDir?: string,
  now?: number,
  extraYaml = ''
) {
  database.syncProjectsFromYaml(
    extraYaml ? `${PROJECTS_YAML}\n${extraYaml}` : PROJECTS_YAML,
    avatarsDir,
    now
  );
  for (const agent of database.getAllActiveAgents()) {
    database.setAgentLadders(agent.slug, ALL_SLOTS, now);
  }
}

const LADDERS_YAML = `
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  discord: '1564121375558340768'
  team: pools
  status: active
  min: 4
  teams: 20
`;

const SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const RBY_HARVESTED_TEAMS = generateValidHarvestedTeams('gen1ou', 4);

// Reuse a single listening TCP socket across sequential `startTestServer` calls so rapid
// ephemeral-port churn + `closeAllConnections()` never trips macOS loopback TIME_WAIT ETIMEDOUT.
let sharedTestServer: http.Server | undefined;
let sharedTestBaseUrl: string | undefined;
let sharedTestHandler: http.RequestListener | undefined;

async function ensureSharedTestServer(): Promise<string> {
  if (sharedTestServer && sharedTestBaseUrl) return sharedTestBaseUrl;
  sharedTestServer = http.createServer((req, res) => {
    if (!sharedTestHandler) {
      res.statusCode = 503;
      res.end('No active test handler');
      return;
    }
    sharedTestHandler(req, res);
  });
  await new Promise<void>(resolve => sharedTestServer!.listen(0, '127.0.0.1', resolve));
  const addr = sharedTestServer.address() as {port: number};
  sharedTestBaseUrl = `http://127.0.0.1:${addr.port}`;
  return sharedTestBaseUrl;
}

afterAll(async () => {
  if (!sharedTestServer) return;
  const server = sharedTestServer;
  sharedTestServer = undefined;
  sharedTestBaseUrl = undefined;
  sharedTestHandler = undefined;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
});

async function startTestServer(app: polka.Polka): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const handler: http.RequestListener = (req, res) => {
    void (app.handler as http.RequestListener)(req, res);
  };
  if (!sharedTestHandler) {
    sharedTestHandler = handler;
    let baseUrl: string;
    try {
      baseUrl = await ensureSharedTestServer();
    } catch (err) {
      if (sharedTestHandler === handler) sharedTestHandler = undefined;
      throw err;
    }
    return {
      baseUrl,
      close: () => {
        if (sharedTestHandler === handler) sharedTestHandler = undefined;
        return Promise.resolve();
      },
    };
  }
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as {port: number};
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function apiJson(
  baseUrl: string,
  method: 'GET' | 'POST',
  route: string,
  secret?: string,
  body?: unknown
): Promise<{status: number; data: Record<string, unknown>}> {
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers.Authorization = `Bearer ${secret}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as Record<string, unknown>;
  return {status: res.status, data};
}

function parseSseChunks(raw: string): Array<{event: string; data: unknown}> {
  const out: Array<{event: string; data: unknown}> = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n');
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      out.push({event, data: JSON.parse(dataLines.join('\n')) as unknown});
    }
  }
  return out;
}

async function openPersistentSse(baseUrl: string, route: string) {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}${route}`, {signal: abort.signal});
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const received: Array<{event: string; data: Record<string, unknown>}> = [];
  const pump = (async () => {
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        let sep = buffer.indexOf('\n\n');
        while (sep >= 0) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          for (const item of parseSseChunks(`${block}\n\n`)) {
            received.push({event: item.event, data: item.data as Record<string, unknown>});
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch {}
  })();
  const waitForEvent = async (eventName: string, minCount = 1) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const matches = received.filter(e => e.event === eventName);
      if (matches.length >= minCount) return matches[minCount - 1];
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for SSE event "${eventName}"`);
  };
  return {
    received,
    waitForEvent,
    close: async () => {
      abort.abort();
      await pump;
    },
  };
}

describe('Arena Control API submissions', () => {
  let tmpDir: string;
  let samplesDir: string;
  let db: Database;
  let ctrl: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};
  let events: string[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-sub-'));
    samplesDir = path.join(tmpDir, 'samples');
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_700_000_000);
    syncQualifiedProjects(db, tmpDir, 1_700_000_000);
    events = [];
    const app = polka();
    ctrl = arena.register(app, {
      db,
      auth: new auth.Auth({db, config: AUTH_CFG}),
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      samplesDir,
      onUpdate: reason => {
        events.push(reason);
      },
    });
    srv = await startTestServer(app);
  });

  afterEach(async () => {
    ctrl.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  afterAll(async () => {
    await sim.closeAllWorkers();
  });

  test('rejects missing or invalid Bearer tokens on /api/arena/* with 401', async () => {
    const unauth = await apiJson(srv.baseUrl, 'GET', '/api/arena/pending-submissions');
    expect(unauth.status).toBe(401);

    const wrong = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/arena/pending-submissions',
      'wrong-secret'
    );
    expect(wrong.status).toBe(401);
  });

  test('returns decrypted pull tokens plus 1-indexed team slots on pending-submissions',
    async () => {
      const zeroAgent = db.getAgentBySlug('0-error')!;
      const dev = db.getDeveloperByGitHub('pre')!;
      const vgcTeams = Array.from({length: 20}, (_, idx) => `packed-team-${idx + 1}`);
      const sub1 = db.createSubmission({
        agentId: zeroAgent.id,
        developerId: dev.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA,
        authTokenEncoding: encryptSecret('ghp_private_pull_token', AUTH_CFG.sessionSecret),
        ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: vgcTeams},
        now: 1_700_000_100,
      });

      const pendingRes = await apiJson(
        srv.baseUrl,
        'GET',
        '/api/arena/pending-submissions',
        ARENA_SECRET
      );
      expect(pendingRes.status).toBe(200);
      const submissions = pendingRes.data.submissions as Array<Record<string, unknown>>;
      expect(submissions).toHaveLength(1);
      expect(submissions[0].versionId).toBe(sub1.id);
      expect(submissions[0].authToken).toBe('ghp_private_pull_token');
      expect(
        (submissions[0].teamsByLadder as Record<string, string[]>).gen9championsvgc2026regmc
      ).toHaveLength(20);

      const slots = db.db.prepare(
        `SELECT MIN(team_index) AS minSlot, MAX(team_index) AS maxSlot
         FROM agent_ladder_teams WHERE agent_id = ?`
      ).get(zeroAgent.id) as {minSlot: number; maxSlot: number};
      expect(slots).toEqual({minSlot: 1, maxSlot: 20});
    });

  test('samples smokeTeams on pending-submissions only for referenced harvested targets',
    async () => {
      seedSampleTeams(samplesDir, 'gen1ou', [RBY_TEAM_ONE, RBY_TEAM_TWO]);
      db.replaceLadderTeams('gen1ou20261109', ['harvested-team-a', 'harvested-team-b']);
      db.upsertTournament({
        id: '98',
        name: 'Tournament #98: RBY Harvested',
        format: 'gen1ou',
        version: '0.11.0',
        team: 'harvested',
        gamesPerMatchup: 4,
        parallelTables: 1,
        hardware: 'GCP L4',
        status: 'scheduled',
        startsAt: 1_900_000_000,
      });

      // Idle poll: no pending submissions -> omit smokeTeams and harvested tournament teamPool.
      const idleRes = await apiJson(
        srv.baseUrl,
        'GET',
        '/api/arena/pending-submissions',
        ARENA_SECRET
      );
      expect(idleRes.status).toBe(200);
      const idleLadders = idleRes.data.ladders as Array<{id: string; smokeTeams?: string[]}>;
      const idleTours = idleRes.data.tournaments as Array<{
        id: string;
        teamPool?: string[];
        smokeTeams?: string[];
      }>;
      expect(idleLadders.find(l => l.id === 'gen1ou20261109')?.smokeTeams).toBeUndefined();
      expect(idleTours.find(t => t.id === '98')?.teamPool).toBeUndefined();
      expect(idleTours.find(t => t.id === '98')?.smokeTeams).toBeUndefined();

      // Pending harvested tournament submission: supply sample smokeTeams without teamPool.
      const zeroAgent = db.getAgentBySlug('0-error')!;
      db.createSubmission({
        agentId: zeroAgent.id,
        version: '1.0.0-t98',
        package: 'oci',
        url: 'ghcr.io/pkmn/0-error:1.0.0-t98',
        sha256: SHA,
        ladderIds: [],
        tournamentIds: ['98'],
        now: 1_700_000_200,
      });
      const tourRes = await apiJson(
        srv.baseUrl,
        'GET',
        '/api/arena/pending-submissions?target=tournament',
        ARENA_SECRET
      );
      expect(tourRes.status).toBe(200);
      const tourLadders = tourRes.data.ladders as Array<{id: string; smokeTeams?: string[]}>;
      const tourTours = tourRes.data.tournaments as Array<{
        id: string;
        teamPool?: string[];
        smokeTeams?: string[];
      }>;
      expect(tourLadders.find(l => l.id === 'gen1ou20261109')?.smokeTeams).toBeUndefined();
      const harvestedTour = tourTours.find(t => t.id === '98');
      expect(harvestedTour?.teamPool).toBeUndefined();
      expect(harvestedTour?.smokeTeams).toHaveLength(2);
      expect(harvestedTour?.smokeTeams?.[0]).not.toBe(harvestedTour?.smokeTeams?.[1]);
      expect(harvestedTour?.smokeTeams).not.toContain('harvested-team-a');
    });

  test('wipes auth tokens plus pending pool teams when smoke test fails', async () => {
    const fpAgent = db.getAgentBySlug('foul-play')!;
    const vgcTeams = Array.from({length: 20}, (_, idx) => `packed-team-${idx + 1}`);
    const fpSubFail = db.createSubmission({
      agentId: fpAgent.id,
      version: '0.9.0',
      package: 'oci',
      url: 'ghcr.io/pmariglia/foul-play:0.9.0',
      sha256: SHA,
      authTokenEncoding: encryptSecret('ghcr_secret', AUTH_CFG.sessionSecret),
      ladderIds: ['gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: vgcTeams},
      now: 1_700_000_110,
    });

    const failStatus = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/submission-status',
      ARENA_SECRET,
      {
        versionId: fpSubFail.id,
        smokeStatus: 'failed',
        smokeError: 'Exited with code 1 during Turn 1',
      }
    );
    expect(failStatus.status).toBe(200);
    expect(db.getVersionById(fpSubFail.id)!.authTokenEncoding).toBeUndefined();
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', fpAgent.id)).toHaveLength(0);
    expect(db.computeAgentSubmissionStatus(fpAgent.id, 1_700_000_120).canSubmit).toBe(true);
  });

  test('activates pool teams plus champion entries when smoke test passes', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    const vgcTeams = Array.from({length: 20}, (_, idx) => `packed-team-${idx + 1}`);
    const sub1 = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA,
      authTokenEncoding: encryptSecret('ghp_private_pull_token', AUTH_CFG.sessionSecret),
      ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: vgcTeams},
      now: 1_700_000_100,
    });

    const pass1 = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/submission-status',
      ARENA_SECRET,
      {
        versionId: sub1.id,
        smokeStatus: 'passed',
        unpackedBytes: 210_000_000,
        smokeDurationMillis: 2100,
        smokeTurnMillis: 350,
        smokePeakRam: 980,
      }
    );
    expect(pass1.status).toBe(200);
    expect(db.getVersionById(sub1.id)!.authTokenEncoding).toBeUndefined();
    expect(db.hasActiveLadderTeams('gen9championsvgc2026regmc', zeroAgent.id)).toBe(true);
    expect(db.getActiveEntriesForAgent(zeroAgent.id).map(e => e.role)).toEqual([
      'champion',
      'champion',
    ]);
    expect(events).toContain('submission-status');
  });

  test('retires the weaker active version automatically when a 3rd version passes', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    const sub1 = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_700_000_100,
    });
    await apiJson(srv.baseUrl, 'POST', '/api/arena/submission-status', ARENA_SECRET, {
      versionId: sub1.id,
      smokeStatus: 'passed',
    });
    db.db.prepare('UPDATE agent_versions SET activated_at = 1700000100 WHERE id = ?').run(sub1.id);
    db.db.prepare(
      `UPDATE ladder_entries
       SET elo = 1520, se = 20, matches = 30, ranked_at = 1700500000
       WHERE version_id = ?`
    ).run(sub1.id);

    const sub2 = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_702_000_000,
    });
    await apiJson(srv.baseUrl, 'POST', '/api/arena/submission-status', ARENA_SECRET, {
      versionId: sub2.id,
      smokeStatus: 'passed',
    });
    db.db.prepare('UPDATE agent_versions SET activated_at = 1702000000 WHERE id = ?').run(sub2.id);
    db.db.prepare(
      `UPDATE ladder_entries
       SET elo = 1650, se = 18, matches = 32, ranked_at = 1702500000
       WHERE version_id = ?`
    ).run(sub2.id);

    const sub3 = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.2.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.2.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_704_000_000,
    });
    const pass3 = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/submission-status',
      ARENA_SECRET,
      {versionId: sub3.id, smokeStatus: 'passed'}
    );
    expect(pass3.status).toBe(200);
    expect(pass3.data.retiredByLadder).toEqual({gen1ou20261109: sub1.id});

    const rbyActive = db.getActiveEntriesForAgent(zeroAgent.id)
      .filter(e => e.ladderId === 'gen1ou20261109');
    expect(rbyActive.map(e => `${e.version}:${e.role}`)).toEqual([
      '1.1.0:champion',
      '1.2.0:challenger',
    ]);
  });
});

describe('Arena live heartbeats & match completion', () => {
  let tmpDir: string;
  let db: Database;
  let ctrl: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};
  let fakeNow: number;
  let vZeroId: number;
  let vFpId: number;

  const baseHeartbeat = {
    heartbeatSeq: 1,
    matchId: 'gen1ou-0000000001',
    ladderId: 'gen1ou20261109',
    format: 'gen1ou',
    game: 1,
    turn: 5,
    activeSlot: 'p1',
    turnBudgetSeconds: 150,
    incrementSeconds: 10,
    p1: {
      slug: '0-error',
      name: '0 ERROR',
      version: '1.0.0',
      bankSeconds: 148,
      lastTurnMillis: 310,
      meanTurnMillis: 300,
      ram: 900,
    },
    p2: {
      slug: 'foul-play',
      name: 'Foul Play',
      version: '1.0.0',
      bankSeconds: 150,
      lastTurnMillis: 420,
      meanTurnMillis: 410,
      ram: 1100,
    },
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-live-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
    syncQualifiedProjects(db, tmpDir, 1_760_000_000);

    const zeroAgent = db.getAgentBySlug('0-error')!;
    const fpAgent = db.getAgentBySlug('foul-play')!;
    const vZero = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_010,
    });
    const vFp = db.createSubmission({
      agentId: fpAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_020,
    });
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_760_000_030});
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: 1_760_000_030});
    db.setLadderAnchor('gen1ou20261109', 'foul-play', '1.0.0', 1_760_000_035);
    vZeroId = vZero.id;
    vFpId = vFp.id;

    fakeNow = 1_760_001_000;
    const app = polka();
    ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      sessionSecret: AUTH_CFG.sessionSecret,
      publicDir: tmpDir,
      watchdogTimeoutMillis: 0,
      now: () => fakeNow,
    });
    srv = await startTestServer(app);
  });

  afterEach(async () => {
    ctrl.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  const fetchLive = async () => {
    const res = await fetch(`${srv.baseUrl}/api/live.json`);
    expect(res.status).toBe(200);
    return {etag: res.headers.get('etag'), doc: await res.json() as arena.LiveDocument};
  };

  test('serves /api/live.json with ETag 304 caching on heartbeat', async () => {
    const hb1 = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/heartbeat',
      ARENA_SECRET,
      baseHeartbeat
    );
    expect(hb1.status).toBe(200);
    const {doc, etag} = await fetchLive();
    expect(doc.stale).toBe(false);
    expect(doc.live?.slot).toBe('rby');
    expect(etag).toBeTruthy();

    const notMod = await fetch(`${srv.baseUrl}/api/live.json`, {
      headers: {'If-None-Match': etag!},
    });
    expect(notMod.status).toBe(304);
  });

  test('preserves turnStartedAt within the same turn while advancing on turn change', async () => {
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, baseHeartbeat);
    fakeNow = 1_760_001_004;
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      heartbeatSeq: 2,
    });
    expect((await fetchLive()).doc.live?.turnStartedAt).toBe(1_760_001_000);

    fakeNow = 1_760_001_009;
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      heartbeatSeq: 3,
      turn: 6,
      activeSlot: 'p2',
    });
    expect((await fetchLive()).doc.live?.turnStartedAt).toBe(1_760_001_009);
  });

  test('tracks startedAt from heartbeat payload or preserves first-seen match start', async () => {
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, baseHeartbeat);
    expect((await fetchLive()).doc.live?.startedAt).toBe(1_760_001_000);

    fakeNow = 1_760_001_040;
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      heartbeatSeq: 2,
      turn: 9,
    });
    expect((await fetchLive()).doc.live?.startedAt).toBe(1_760_001_000);

    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      matchId: 'match-explicit-start',
      heartbeatSeq: 1,
      startedAt: 1_760_000_950,
    });
    expect((await fetchLive()).doc.live?.startedAt).toBe(1_760_000_950);
  });

  test('accepts a higher game number even when heartbeatSeq resets after restart', async () => {
    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      matchId: 'match-resumed',
      game: 1,
      heartbeatSeq: 45,
      turn: 12,
    });
    expect((await fetchLive()).doc.live?.game).toBe(1);

    await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      matchId: 'match-resumed',
      game: 2,
      heartbeatSeq: 1,
      turn: 1,
    });
    const live = (await fetchLive()).doc.live;
    expect(live?.game).toBe(2);
    expect(live?.turn).toBe(1);
  });

  test('persists scheduler snapshot without leaking to /api/live.json', async () => {
    const scheduler = {
      globalMatchCount: 42,
      lastMatchByLadder: {gen1ou20261109: 40},
      hotVersionIds: [1, 2],
      unavailableVersionIds: [3],
    };
    const res = await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      heartbeatSeq: 10,
      scheduler,
    });
    expect(res.status).toBe(200);
    expect(ctrl.getState().scheduler).toEqual(scheduler);

    const live = (await fetchLive()).doc.live as unknown as Record<string, unknown>;
    expect(live.scheduler).toBeUndefined();
  });

  test('exposes pick breakdown from match heartbeat on /api/live.json', async () => {
    const pick = {
      info: 0.412,
      focus: 1.24,
      repeat: 0.85,
      aging: 1.15,
      residency: 1.15,
      score: 0.574,
      pairMatches: 2,
      seDiffElo: 88,
      variance: 0.25,
    };
    const res = await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      ...baseHeartbeat,
      heartbeatSeq: 11,
      pick,
    });
    expect(res.status).toBe(200);
    expect((await fetchLive()).doc.live?.pick).toEqual(pick);
  });

  test('persists scheduler snapshot on idle heartbeat', async () => {
    const scheduler = {
      globalMatchCount: 50,
      lastMatchByLadder: {gen1ou20261109: 50},
      hotVersionIds: [2],
      unavailableVersionIds: [],
    };
    const res = await apiJson(srv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, {
      idle: true,
      scheduler,
    });
    expect(res.status).toBe(200);
    expect(ctrl.getState().scheduler).toEqual(scheduler);
  });

  test('redacts pool team hashes on live heartbeat slots to P1/P2 provenance only', async () => {
    const hbOk = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/heartbeat',
      ARENA_SECRET,
      {
        ...baseHeartbeat,
        game: 2,
        game1Summary: {
          winnerSlot: 'p1',
          turns: 9,
          p1: {
            meanTurnMillis: 250,
            bankSeconds: 140,
            ram: 900,
            team: 'P1:16d479804e3d',
          },
          p2: {
            meanTurnMillis: 310,
            bankSeconds: 135,
            ram: 1100,
            team: 'b7b8bb1cbc73',
          },
        },
        p1: {...baseHeartbeat.p1, team: 'b7b8bb1cbc73'},
        p2: {...baseHeartbeat.p2, team: 'P1:16d479804e3d'},
      }
    );
    expect(hbOk.status).toBe(200);
    const {doc} = await fetchLive();
    expect(doc.live?.p1.team).toBeUndefined();
    expect(doc.live?.p2.team).toBe('P1');
    expect(doc.live?.game1Summary?.p1?.team).toBe('P1');
    expect(doc.live?.game1Summary?.p2?.team).toBeUndefined();
    expect(JSON.stringify(doc)).not.toContain('b7b8bb1cbc73');
    expect(JSON.stringify(doc)).not.toContain('16d479804e3d');
  });

  test('extracts p1Lines or p2Lines via extractChannelMessages on random ladder heartbeats',
    async () => {
      db.syncLaddersFromYaml(
        `${LADDERS_YAML}\n- name: RAND\n  format: gen9randombattle\n  version: '0.11.0'\n` +
        '  id: gen9randombattle20261109\n  team: random\n  status: active\n',
        1_760_000_000
      );
      const hbRand = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/heartbeat',
        ARENA_SECRET,
        {
          ...baseHeartbeat,
          matchId: 'gen9randombattle-0000001',
          ladderId: 'gen9randombattle20261109',
          format: 'gen9randombattle',
          viewer: {
            lines: [
              '|player|p1|0 ERROR|1',
              '|player|p2|Foul Play|2',
              '|split|p1',
              '|switch|p1a: Pikachu|Pikachu, L80|210/210',
              '|switch|p1a: Pikachu|Pikachu, L80|100/100',
              '|split|p2',
              '|switch|p2a: Charizard|Charizard, L80|250/250',
              '|switch|p2a: Charizard|Charizard, L80|100/100',
              '|turn|1',
            ],
            p1: {pokemon: [{ident: 'p1: Pikachu', details: 'Pikachu, L80', condition: '210/210'}]},
            p2: {
              pokemon: [{ident: 'p2: Charizard', details: 'Charizard, L80', condition: '250/250'}],
            },
          },
        }
      );
      expect(hbRand.status).toBe(200);
      const {doc} = await fetchLive();
      expect(doc.live?.slot).toBe('rand');
      expect(doc.live?.viewer?.p1.lines).toContain('|switch|p1a: Pikachu|Pikachu, L80|210/210');
      expect(doc.live?.viewer?.p1.lines).toContain('|switch|p2a: Charizard|Charizard, L80|100/100');
      expect(doc.live?.viewer?.p2.lines).toContain('|switch|p1a: Pikachu|Pikachu, L80|100/100');
      expect(doc.live?.viewer?.p2.lines).toContain('|switch|p2a: Charizard|Charizard, L80|250/250');
      expect(doc.live?.viewer?.p1.pokemon).toHaveLength(1);
      expect(doc.live?.viewer?.p2.pokemon).toHaveLength(1);
    });

  test('fires disconnect watchdog alert once heartbeat exceeds timeout', async () => {
    const watchdogAlerts: arena.WatchdogAlert[] = [];
    let resolveAlert!: () => void;
    const alertFired = new Promise<void>(resolve => {
      resolveAlert = resolve;
    });
    const app = polka();
    const wdCtrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      sessionSecret: AUTH_CFG.sessionSecret,
      publicDir: tmpDir,
      watchdogTimeoutMillis: 60,
      now: () => fakeNow,
      onWatchdogTimeout: alert => {
        watchdogAlerts.push(alert);
        resolveAlert();
      },
    });
    const wdSrv = await startTestServer(app);
    try {
      await apiJson(wdSrv.baseUrl, 'POST', '/api/arena/heartbeat', ARENA_SECRET, baseHeartbeat);
      await alertFired;
      expect(watchdogAlerts).toHaveLength(1);
      expect(watchdogAlerts[0].lastMatchId).toBe('gen1ou-0000000001');
      const liveRes = await fetch(`${wdSrv.baseUrl}/api/live.json`);
      expect(liveRes.status).toBe(200);
      expect(((await liveRes.json()) as arena.LiveDocument).stale).toBe(true);
    } finally {
      wdCtrl.close();
      await wdSrv.close();
    }
  });

  test('settles ratings, Top-1 reign time, streaks, or snapshots across 90 matches', async () => {
    for (let mIdx = 1; mIdx <= 90; mIdx++) {
      fakeNow = 1_760_001_000 + mIdx * 300;
      const isLoss = mIdx % 14 === 0;
      const isSplit = !isLoss && mIdx % 5 === 0;
      const mc = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/match-complete',
        ARENA_SECRET,
        {
          match: {
            id: `gen1ou-${String(mIdx).padStart(10, '0')}`,
            ladderId: 'gen1ou20261109',
            p1VersionId: vZeroId,
            p2VersionId: vFpId,
            seed: `sodium,${mIdx}`,
            game1Outcome: isLoss ? 'L' : 'W',
            game2Outcome: isLoss || isSplit ? 'L' : 'W',
            category: isLoss ? 'LL' : isSplit ? 'WL' : 'WW',
            game1Turns: 28,
            game2Turns: 31,
            game1EndReason: 'normal',
            game2EndReason: mIdx === 5 ? 'timeout' : 'normal',
            p1Game1PeakRam: 950,
            p1Game2PeakRam: 950,
            p2Game1PeakRam: 1120,
            p2Game2PeakRam: 1120,
            p1Game1BankSeconds: 145,
            p1Game2BankSeconds: 140,
            p2Game1BankSeconds: 138,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 310,
            p1Game2MeanTurnMillis: 310,
            p2Game1MeanTurnMillis: 420,
            p2Game2MeanTurnMillis: 420,
            completedAt: fakeNow,
          },
        }
      );
      expect(mc.status).toBe(200);
      expect(mc.data.duplicate).toBe(false);
    }

    const entries = db.getLeaderboardEntries('gen1ou20261109');
    const zeroEntry = entries.find(e => e.versionId === vZeroId)!;
    const fpEntry = entries.find(e => e.versionId === vFpId)!;
    const zeroRaw = db.db.prepare(
      'SELECT * FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen1ou20261109', vZeroId) as Record<string, unknown>;

    expect(zeroEntry.matches).toBe(90);
    expect(zeroEntry.ww).toBe(67);
    expect(zeroEntry.split).toBe(17);
    expect(zeroEntry.ll).toBe(6);
    expect(zeroRaw.timeouts).toBe(1);
    expect(fpEntry.elo).toBeCloseTo(1500, 4);
    expect(zeroEntry.elo).toBeGreaterThan(1650);
    expect(zeroEntry.rankedAt).toBeDefined();
    expect(zeroEntry.rankCurrent).toBe(1);
    expect(zeroRaw.top1_total_seconds as number).toBeGreaterThan(0);

    const zeroAgent = db.getAgentBySlug('0-error')!;
    const famZero = db.db.prepare(
      'SELECT * FROM agent_ladder_stats WHERE ladder_id = ? AND agent_id = ?'
    ).get('gen1ou20261109', zeroAgent.id) as Record<string, unknown>;
    expect(famZero.best_rank).toBe(1);

    const snapshots = db.db.prepare(
      'SELECT COUNT(*) AS cnt FROM rating_snapshots WHERE ladder_id = ?'
    ).get('gen1ou20261109') as {cnt: number};
    expect(snapshots.cnt).toBeGreaterThanOrEqual(4);

    const {doc} = await fetchLive();
    expect(doc.live).toBeUndefined();
    expect(doc.recentMatches).toHaveLength(25);
    expect(doc.totalMatches).toBe(90);
    expect(doc.pageSize).toBe(25);
  });

  test('ignores duplicate match-complete deliveries idempotently', async () => {
    const payload = {
      match: {
        id: 'gen1ou-0000000001',
        ladderId: 'gen1ou20261109',
        p1VersionId: vZeroId,
        p2VersionId: vFpId,
        seed: 'sodium,1',
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 28,
        game2Turns: 31,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 950,
        p1Game2PeakRam: 950,
        p2Game1PeakRam: 1120,
        p2Game2PeakRam: 1120,
        p1Game1BankSeconds: 145,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 138,
        p2Game2BankSeconds: 120,
        p1Game1MeanTurnMillis: 310,
        p1Game2MeanTurnMillis: 310,
        p2Game1MeanTurnMillis: 420,
        p2Game2MeanTurnMillis: 420,
        completedAt: fakeNow,
      },
    };
    const first = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/match-complete',
      ARENA_SECRET,
      payload
    );
    expect(first.data.duplicate).toBe(false);

    const second = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/arena/match-complete',
      ARENA_SECRET,
      payload
    );
    expect(second.status).toBe(200);
    expect(second.data.duplicate).toBe(true);
  });
});

describe('Arena SSE streams', () => {
  let tmpDir: string;
  let db: Database;
  let ctrl: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};
  let client: arena.Client;
  let vZeroId: number;
  let vFpId: number;
  let vMetaId: number;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-sse-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
    syncQualifiedProjects(db, tmpDir, 1_760_000_000);

    const zeroAgent = db.getAgentBySlug('0-error')!;
    const fpAgent = db.getAgentBySlug('foul-play')!;
    const metaAgent = db.getAgentBySlug('metamon')!;

    vZeroId = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_010,
    }).id;
    vFpId = db.createSubmission({
      agentId: fpAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_015,
    }).id;
    vMetaId = db.createSubmission({
      agentId: metaAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/meta.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_020,
    }).id;
    db.applySubmissionStatus({versionId: vZeroId, smokeStatus: 'passed', now: 1_760_000_030});
    db.applySubmissionStatus({versionId: vFpId, smokeStatus: 'passed', now: 1_760_000_030});
    db.applySubmissionStatus({versionId: vMetaId, smokeStatus: 'passed', now: 1_760_000_030});

    db.upsertTournament({
      id: '2',
      name: 'Tournament #2: Gen 1 OU',
      format: 'gen1ou',
      version: '0.11.0',
      gamesPerMatchup: 10,
      parallelTables: 2,
      hardware: 'GCP L4 Spot',
      status: 'running',
      startsAt: 1_760_000_100,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: zeroAgent.id,
      versionId: vZeroId,
      seed: 1,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: fpAgent.id,
      versionId: vFpId,
      seed: 2,
    });
    db.upsertTournamentEntrant({
      tournamentId: '2',
      agentId: metaAgent.id,
      versionId: vMetaId,
      seed: 3,
    });

    const app = polka();
    ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      sessionSecret: AUTH_CFG.sessionSecret,
      publicDir: tmpDir,
      now: () => 1_760_000_500,
    });
    srv = await startTestServer(app);
    client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
  });

  afterEach(async () => {
    ctrl.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('emits single snapshot event on /api/battles/stream?once=1', async () => {
    const onceBattles = await fetch(`${srv.baseUrl}/api/battles/stream?once=1`);
    expect(onceBattles.status).toBe(200);
    const onceEvents = parseSseChunks(await onceBattles.text());
    expect(onceEvents).toHaveLength(1);
    expect(onceEvents[0].event).toBe('snapshot');
  });

  test('broadcasts external tournament status change after summary SSE probe', async () => {
    const stream = await openPersistentSse(srv.baseUrl, '/api/battles/stream?summary=1');
    try {
      const initial = await stream.waitForEvent('status');
      expect((initial.data.runningTournament as {id: string}).id).toBe('2');

      db.setTournamentStatus('2', 'completed', 1_760_000_505);

      const probe = await fetch(`${srv.baseUrl}/api/battles/stream?summary=1&once=1`);
      expect(probe.status).toBe(200);
      const probeEvents = parseSseChunks(await probe.text());
      expect(probeEvents).toHaveLength(1);
      expect(
        (probeEvents[0].data as arena.LiveStatusDocument).runningTournament
      ).toBeUndefined();

      await client.sendHeartbeat({idle: true});
      const updated = await stream.waitForEvent('status', 2);
      expect(updated.data.runningTournament).toBeUndefined();
    } finally {
      await stream.close();
    }
  });

  test('streams live heartbeats then match completions over /api/battles/stream', async () => {
    const battleStream = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
    try {
      const snap = await battleStream.waitForEvent('snapshot');
      expect((snap.data.runningTournament as {id: string}).id).toBe('2');

      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen1ou-live-sse-1',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 3,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_498,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 149,
          lastTurnMillis: 250,
          meanTurnMillis: 250,
          ram: 800,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 300,
          meanTurnMillis: 300,
          ram: 950,
        },
      });
      const liveEvt = await battleStream.waitForEvent('live');
      expect((liveEvt.data.live as {matchId: string}).matchId).toBe('gen1ou-live-sse-1');

      await client.completeMatch({
        match: {
          id: 'gen1ou-live-sse-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vZeroId,
          p2VersionId: vFpId,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 20,
          game2Turns: 24,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 820,
          p1Game2PeakRam: 820,
          p2Game1PeakRam: 960,
          p2Game2PeakRam: 960,
          p1Game1BankSeconds: 145,
          p1Game2BankSeconds: 142,
          p2Game1BankSeconds: 138,
          p2Game2BankSeconds: 130,
          p1Game1MeanTurnMillis: 260,
          p1Game2MeanTurnMillis: 260,
          p2Game1MeanTurnMillis: 310,
          p2Game2MeanTurnMillis: 310,
          completedAt: 1_760_000_500,
        },
      });
      const matchEvt = await battleStream.waitForEvent('match');
      expect((matchEvt.data.match as {id: string}).id).toBe('gen1ou-live-sse-1');
      expect(matchEvt.data.live).toBeUndefined();
    } finally {
      await battleStream.close();
    }
  });

  test('streams multi-table tournament broadcasts over /api/tournaments/:id/stream', async () => {
    expect((await fetch(`${srv.baseUrl}/api/tournaments/999/stream?once=1`)).status).toBe(404);

    const tourStream = await openPersistentSse(srv.baseUrl, '/api/tournaments/2/stream');
    try {
      await tourStream.waitForEvent('snapshot');
      await client.sendTournamentBroadcast('2', {
        table: 1,
        mode: 'load',
        gameId: 't2-rr-g1',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: 1,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 150,
          thinking: true,
          incrementSeconds: 10,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 150,
          thinking: false,
          incrementSeconds: 10,
        },
        lines: ['|gametype|singles', '|player|p1|0 ERROR|1', '|player|p2|Foul Play|2', '|turn|1'],
      });
      const loadEvt = await tourStream.waitForEvent('table-load');
      expect((loadEvt.data.table as {gameId: string}).gameId).toBe('t2-rr-g1');

      await client.sendTournamentBroadcast('2', {
        table: 1,
        mode: 'append',
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 142,
          thinking: false,
          incrementSeconds: 10,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 148,
          thinking: true,
          incrementSeconds: 10,
        },
        lines: ['|move|p1a: Tauros|Body Slam|p2a: Chansey', '|turn|2'],
      });
      const appendEvt = await tourStream.waitForEvent('table-append');
      expect(appendEvt.data.lines as string[]).toContain('|turn|2');

      await client.sendTournamentBroadcast('2', {table: 2, idle: true, label: 'Table 2'});
      await tourStream.waitForEvent('table-idle');

      await client.sendTournamentBroadcast('2', {off: true});
      await tourStream.waitForEvent('broadcast-end');
    } finally {
      await tourStream.close();
    }
  });

  test('writes .log.json files while streaming live tournament standings updates', async () => {
    const tourStream = await openPersistentSse(srv.baseUrl, '/api/tournaments/2/stream');
    try {
      await tourStream.waitForEvent('snapshot');
      const gc1 = await client.completeTournamentGame('2', {
        table: 1,
        logs: [JSON.stringify({
          log: [
            '|gametype|singles',
            '|player|p1|0 ERROR|1',
            '|player|p2|Foul Play|2',
            '|win|0 ERROR',
          ],
        })],
        game: {
          id: 't2-rr-g1',
          stage: 'Round Robin',
          cycle: 1,
          matchupGame: 1,
          outcome: 'W',
          p1: {versionId: vZeroId},
          p2: {versionId: vFpId},
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 22,
              endReason: 'normal',
              p1: {bankSeconds: 140},
              p2: {bankSeconds: 120},
            },
          ],
          completedAt: 1_760_000_520,
        },
      });
      expect(gc1.duplicate).toBe(false);
      expect(gc1.logHref).toBe('/arena/tournaments/2/t2-rr-g1.log.json');
      expect(fs.existsSync(path.join(tmpDir, 'arena', 'tournaments', '2', 't2-rr-g1.log.json')))
        .toBe(true);

      const gcEvt = await tourStream.waitForEvent('game-complete');
      expect(gcEvt.data.completedGames).toBe(1);
      const standingsAfter1 = gcEvt.data.standings as Array<{
        slug: string;
        points: number;
        elo: number;
      }>;
      expect(standingsAfter1[0].slug).toBe('0-error');
      expect(standingsAfter1[0].points).toBe(1);
      expect(standingsAfter1[0].elo).toBeGreaterThan(1500);

      const gcDup = await client.completeTournamentGame('2', {
        game: {
          id: 't2-rr-g1',
          stage: 'Round Robin',
          cycle: 1,
          matchupGame: 1,
          outcome: 'W',
          p1: {versionId: vZeroId},
          p2: {versionId: vFpId},
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 22,
              endReason: 'normal',
              p1: {bankSeconds: 140},
              p2: {bankSeconds: 120},
            },
          ],
          completedAt: 1_760_000_520,
        },
      });
      expect(gcDup.duplicate).toBe(true);

      await client.completeTournamentGame('2', {
        tournamentStatus: 'completed',
        game: {
          id: 't2-rr-g2',
          stage: 'Round Robin',
          cycle: 1,
          matchupGame: 2,
          outcome: 'W',
          p1: {versionId: vFpId},
          p2: {versionId: vMetaId},
          games: [
            {
              gameNumber: 1,
              seed: '5,6,7,8',
              outcome: 'W',
              turns: 30,
              endReason: 'normal',
              p1: {bankSeconds: 130},
              p2: {bankSeconds: 110},
            },
          ],
          completedAt: 1_760_000_600,
        },
      });
      expect(db.getTournament('2')?.status).toBe('completed');
      expect(db.getTournamentEntrants('2')[0].finalRank).toBe(1);
    } finally {
      await tourStream.close();
    }
  });

  test('writes per-game replay logs for Best-of-N tournament matches', async () => {
    db.upsertTournament({
      id: '2',
      name: 'Tournament #2: VGC 2026 Reg M-C OTS BO3',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      rulesJson: JSON.stringify(['Open Team Sheets', 'Best of = 3']),
      gamesPerMatchup: 10,
      parallelTables: 2,
      hardware: 'GCP L4 Spot',
      status: 'running',
      startsAt: 1_760_000_100,
    });
    const tourStream = await openPersistentSse(srv.baseUrl, '/api/tournaments/2/stream');
    try {
      await tourStream.waitForEvent('snapshot');
      await client.sendTournamentBroadcast('2', {
        table: 1,
        mode: 'load',
        gameId: 't2-bo3-m1',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: 1,
        bestOf: 3,
        game: 2,
        summaries: [{winnerSlot: 'p1', turns: 8}],
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 150,
          thinking: true,
          incrementSeconds: 15,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 150,
          thinking: false,
          incrementSeconds: 15,
        },
        lines: ['|gametype|doubles', '|player|p1|0 ERROR|1', '|player|p2|Foul Play|2', '|turn|1'],
      });
      const loadEvt = await tourStream.waitForEvent('table-load');
      const loadedTable = loadEvt.data.table as {
        seriesLeftHtml?: string;
        seriesRightHtml?: string;
      };
      expect(loadedTable.seriesLeftHtml).toContain('0 ERROR');
      expect(loadedTable.seriesRightHtml).toContain('Match 1');
      expect(loadedTable.seriesRightHtml).toContain('Game 2 / 3');
      expect(loadedTable.seriesRightHtml).toContain('G1');
      expect(loadedTable.seriesRightHtml).toContain('0 ERROR (8t)');

      const gc = await client.completeTournamentGame('2', {
        table: 1,
        logs: [
          JSON.stringify({log: ['|gametype|doubles', '|win|0 ERROR']}),
          JSON.stringify({log: ['|gametype|doubles', '|win|Foul Play']}),
          JSON.stringify({log: ['|gametype|doubles', '|win|0 ERROR']}),
        ],
        game: {
          id: 't2-bo3-m1',
          stage: 'Round Robin',
          cycle: 1,
          matchupGame: 1,
          outcome: 'W',
          p1: {versionId: vZeroId},
          p2: {versionId: vFpId},
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 8,
              endReason: 'normal',
              p1: {bankSeconds: 140},
              p2: {bankSeconds: 125},
            },
            {
              gameNumber: 2,
              seed: '5,6,7,8',
              outcome: 'L',
              turns: 9,
              endReason: 'normal',
              p1: {bankSeconds: 130},
              p2: {bankSeconds: 136},
            },
            {
              gameNumber: 3,
              seed: '9,10,11,12',
              outcome: 'W',
              turns: 8,
              endReason: 'normal',
              p1: {bankSeconds: 132},
              p2: {bankSeconds: 118},
            },
          ],
          completedAt: 1_760_000_540,
        },
      });
      expect(gc.duplicate).toBe(false);
      expect(gc.gameLogHrefs).toEqual([
        '/arena/tournaments/2/t2-bo3-m1-g1.log.json',
        '/arena/tournaments/2/t2-bo3-m1-g2.log.json',
        '/arena/tournaments/2/t2-bo3-m1-g3.log.json',
      ]);
      expect(
        fs.existsSync(path.join(tmpDir, 'arena', 'tournaments', '2', 't2-bo3-m1-g1.log.json'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(tmpDir, 'arena', 'tournaments', '2', 't2-bo3-m1-g2.log.json'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(tmpDir, 'arena', 'tournaments', '2', 't2-bo3-m1-g3.log.json'))
      ).toBe(true);
    } finally {
      await tourStream.close();
    }
  });

  test('paginates tournament games over /api/tournaments/:id/games.json', async () => {
    for (let i = 1; i <= 30; i++) {
      db.upsertTournamentGame({
        id: `t2-pg-${String(i).padStart(2, '0')}`,
        tournamentId: '2',
        stage: 'Round Robin',
        cycle: i,
        matchupGame: i,
        status: 'completed',
        outcome: 'W',
        p1: {versionId: vZeroId},
        p2: {versionId: vFpId},
        games: [{gameNumber: 1, seed: `1,2,3,${i}`, outcome: 'W', turns: 15}],
        completedAt: 1_760_000_000 + i * 10,
      });
    }

    const p1Res = await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?page=1&limit=25`);
    expect(p1Res.status).toBe(200);
    expect(p1Res.headers.get('cache-control')).toBe('no-cache');
    const etag = p1Res.headers.get('etag');
    expect(etag).toBeTruthy();
    const p1 = await p1Res.json() as {
      total: number;
      totalPages: number;
      page: number;
      hasPrev: boolean;
      hasNext: boolean;
      games: Array<{id: string}>;
    };
    expect(p1.total).toBe(30);
    expect(p1.totalPages).toBe(2);
    expect(p1.page).toBe(1);
    expect(p1.hasPrev).toBe(false);
    expect(p1.hasNext).toBe(true);
    expect(p1.games).toHaveLength(25);
    expect(p1.games[0].id).toBe('t2-pg-30');

    const cached = await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?page=1&limit=25`, {
      headers: {'if-none-match': etag!},
    });
    expect(cached.status).toBe(304);

    const p2Res = await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?page=2&limit=25`);
    const p2 = await p2Res.json() as {
      hasPrev: boolean;
      hasNext: boolean;
      games: Array<{id: string}>;
    };
    expect(p2.hasPrev).toBe(true);
    expect(p2.hasNext).toBe(false);
    expect(p2.games).toHaveLength(5);
    expect(p2.games[0].id).toBe('t2-pg-05');

    const offRes = await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?offset=23&limit=4`);
    const off = await offRes.json() as {
      offset: number;
      hasPrev: boolean;
      hasNext: boolean;
      games: Array<{id: string}>;
    };
    expect(off.offset).toBe(23);
    expect(off.hasPrev).toBe(true);
    expect(off.hasNext).toBe(true);
    expect(off.games.map(g => g.id)).toEqual(['t2-pg-07', 't2-pg-06', 't2-pg-05', 't2-pg-04']);

    expect((await fetch(`${srv.baseUrl}/api/tournaments/999/games.json`)).status).toBe(404);
    expect((await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?page=0`)).status).toBe(400);
    expect((await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?limit=999`)).status).toBe(400);
    expect((await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?offset=-1`)).status).toBe(400);
  });

  test('emits minisprites for paginated /api/tournaments/:id/games.json pages', async () => {
    db.upsertTournamentGame({
      id: 't2-mini-1',
      tournamentId: '2',
      stage: 'Round Robin',
      cycle: 1,
      matchupGame: 1,
      status: 'completed',
      outcome: 'W',
      p1: {versionId: vZeroId, team: 'Pikachu|||Static|Thunderbolt|||||||50|'},
      p2: {versionId: vFpId, team: 'Garchomp|||RoughSkin|Earthquake|||||||50|'},
      games: [{gameNumber: 1, seed: '1,2,3,4', outcome: 'W', turns: 10}],
      completedAt: 1_760_000_500,
    });
    const res = await fetch(`${srv.baseUrl}/api/tournaments/2/games.json?page=1&limit=10`);
    expect(res.status).toBe(200);
    const body = await res.json() as {minisprites?: Record<string, [number, number]>};
    expect(body.minisprites).toBeDefined();
    expect(body.minisprites!.pikachu).toBeDefined();
    expect(body.minisprites!.garchomp).toBeDefined();
  });

  test('streams heartbeat smokeTesting transitions over /api/battles/stream', async () => {
    const stream = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
    try {
      await stream.waitForEvent('snapshot');

      await client.sendHeartbeat({
        idle: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
      });
      const startEvt = await stream.waitForEvent('live', 1);
      expect(startEvt.data.smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});
      expect(startEvt.data.live).toBeUndefined();

      await client.sendHeartbeat({idle: true});
      const clearEvt = await stream.waitForEvent('live', 2);
      expect(clearEvt.data.smokeTesting).toBeUndefined();
    } finally {
      await stream.close();
    }
  });

  test('streams diagnostic-live smokeTesting transitions over /api/battles/stream', async () => {
    const stream = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
    try {
      await stream.waitForEvent('snapshot');

      const diagFrame: arena.DiagnosticLivePayload = {
        versionId: 42,
        agentId: 1,
        agentSlug: '0-error',
        agentName: '0 ERROR',
        version: '1.0.0',
        format: 'gen9ou',
        targetName: 'Gen 9 OU',
        phase: 'battle',
        turn: 1,
        turnStartedAt: 1_760_000_000,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
        p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
        lines: ['|turn|1'],
      };
      await client.sendDiagnosticLive(diagFrame);
      const startEvt = await stream.waitForEvent('live', 1);
      expect(startEvt.data.smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});

      await client.sendDiagnosticLive({...diagFrame, turn: 2, lines: ['|turn|1', '|turn|2']});
      await client.sendDiagnosticLive({done: true, agentId: 1, versionId: 42});
      const doneEvt = await stream.waitForEvent('live', 2);
      expect(doneEvt.data.smokeTesting).toBeUndefined();
      expect(stream.received.filter(e => e.event === 'live')).toHaveLength(2);
    } finally {
      await stream.close();
    }
  });

  test('clears heartbeat smokeTesting when diagnostic-live reports done', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    const stream = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
    try {
      await stream.waitForEvent('snapshot');
      await client.sendHeartbeat({
        idle: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
      });
      await stream.waitForEvent('live', 1);

      await client.sendDiagnosticLive({
        versionId: vZeroId,
        agentId: zeroAgent.id,
        agentSlug: '0-error',
        agentName: '0 ERROR',
        version: '1.0.0',
        format: 'gen1ou',
        targetName: 'RBY',
        phase: 'battle',
        turn: 1,
        turnStartedAt: 1_760_000_050,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
        p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
        lines: ['|turn|1'],
      });
      await client.sendDiagnosticLive({done: true, agentId: zeroAgent.id, versionId: vZeroId});

      const cleared = await stream.waitForEvent('live', 2);
      expect(cleared.data.smokeTesting).toBeUndefined();
      expect(ctrl.getState().smokeTesting).toBeUndefined();
    } finally {
      await stream.close();
    }
  });

  test('clears heartbeat smokeTesting when submission-status reports completion', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    db.db.prepare('UPDATE ladder_entries SET ranked_at = 1760000030 WHERE version_id = ?').run(
      vZeroId
    );
    const pendingId = db.createSubmission({
      agentId: zeroAgent.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-2.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030 + 15 * 86400,
    }).id;
    const stream = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
    try {
      await stream.waitForEvent('snapshot');
      await client.sendHeartbeat({
        idle: true,
        smokeTesting: {slug: '0-error', name: '0 ERROR'},
      });
      await stream.waitForEvent('live', 1);

      await client.reportSubmissionStatus({
        versionId: pendingId,
        smokeStatus: 'failed',
        smokeError: 'Package unpack/verification failed',
      });

      const cleared = await stream.waitForEvent('live', 2);
      expect(cleared.data.smokeTesting).toBeUndefined();
      expect(ctrl.getState().smokeTesting).toBeUndefined();
    } finally {
      await stream.close();
    }
  });

  test('keeps heartbeat smokeTesting when submission-status targets another agent', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    db.db.prepare('UPDATE ladder_entries SET ranked_at = 1760000030 WHERE version_id = ?').run(
      vZeroId
    );
    const pendingId = db.createSubmission({
      agentId: zeroAgent.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-2.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030 + 15 * 86400,
    }).id;

    await client.sendHeartbeat({
      idle: true,
      smokeTesting: {slug: 'foul-play', name: 'Foul Play'},
    });
    await client.reportSubmissionStatus({
      versionId: pendingId,
      smokeStatus: 'failed',
      smokeError: 'Late outbox replay',
    });

    expect(ctrl.getState().smokeTesting).toEqual({slug: 'foul-play', name: 'Foul Play'});
  });

  test('ignores late diagnostic-live frames after done', async () => {
    const diagFrame: arena.DiagnosticLivePayload = {
      versionId: 42,
      agentId: 1,
      agentSlug: '0-error',
      agentName: '0 ERROR',
      version: '1.0.0',
      format: 'gen9ou',
      targetName: 'Gen 9 OU',
      phase: 'battle',
      turn: 1,
      turnStartedAt: 1_760_000_000,
      turnBudgetSeconds: 150,
      incrementSeconds: 15,
      p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
      p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
      lines: ['|turn|1'],
    };
    await client.sendDiagnosticLive(diagFrame);
    await client.sendDiagnosticLive({done: true, agentId: 1, versionId: 42});
    await client.sendDiagnosticLive({...diagFrame, turn: 2});

    expect(ctrl.getLiveDiagnostic(1)).toBeUndefined();
    expect(ctrl.getState().smokeTesting).toBeUndefined();
  });

  test('clears orphaned live diagnostics on plain idle heartbeat', async () => {
    await client.sendDiagnosticLive({
      versionId: 43,
      agentId: 1,
      agentSlug: '0-error',
      agentName: '0 ERROR',
      version: '1.0.0',
      format: 'gen9ou',
      targetName: 'Gen 9 OU',
      phase: 'battle',
      turn: 1,
      turnStartedAt: 1_760_000_000,
      turnBudgetSeconds: 150,
      incrementSeconds: 15,
      p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
      p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
      lines: ['|turn|1'],
    });
    expect(ctrl.getState().smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});

    await client.sendHeartbeat({idle: true});
    expect(ctrl.getLiveDiagnostic(1)).toBeUndefined();
    expect(ctrl.getState().smokeTesting).toBeUndefined();
  });

  test('excludes tournament diagnostics from ladder smokeTesting status', async () => {
    await client.sendDiagnosticLive({
      versionId: 44,
      agentId: 1,
      agentSlug: '0-error',
      agentName: '0 ERROR',
      version: '1.0.0',
      format: 'gen9ou',
      targetName: 'Tournament #1: Gen 9 OU',
      tournament: true,
      phase: 'battle',
      turn: 1,
      turnStartedAt: 1_760_000_000,
      turnBudgetSeconds: 150,
      incrementSeconds: 15,
      p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
      p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
      lines: ['|turn|1'],
    });

    expect(ctrl.getLiveDiagnostic(1)?.tournament).toBe(true);
    expect(ctrl.getState().smokeTesting).toBeUndefined();
    expect(ctrl.getLiveDocument().smokeTesting).toBeUndefined();

    // Plain ladder idle heartbeat leaves concurrent GCP tournament diagnostic intact.
    await client.sendHeartbeat({idle: true});
    expect(ctrl.getLiveDiagnostic(1)?.versionId).toBe(44);
  });

  test('does not let tournament diagnostic done clobber active ladder smokeTesting', async () => {
    await client.sendHeartbeat({
      idle: true,
      smokeTesting: {slug: '0-error', name: '0 ERROR', versionId: 100},
    });
    await client.sendDiagnosticLive({
      done: true,
      agentId: 1,
      versionId: 200,
      tournament: true,
    });

    expect(ctrl.getState().smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});
    expect(ctrl.getLiveDocument().smokeTesting).toEqual({slug: '0-error', name: '0 ERROR'});
  });

  test('uses ladder ID in enrichMatchView ladderHref for settling seasons', () => {
    expect(arena.ladderHref({id: 'gen1ou20261109', slot: 'rby', status: 'active'}))
      .toBe('/arena/ladders/rby/');
    expect(arena.ladderHref({id: 'gen1ou20261109', slot: 'rby', status: 'settling'}))
      .toBe('/arena/ladders/gen1ou20261109/');
    expect(arena.ladderHref({id: 'gen1ou20261109', slot: 'rby', status: 'archived'}))
      .toBe('/arena/ladders/gen1ou20261109/');

    const game = {
      gameNumber: 1 as const,
      outcome: 'W' as const,
      turns: 20,
      endReason: 'normal',
      p1: {initMillis: 50, meanTurnMillis: 100, bankSeconds: 140, peakRam: 256},
      p2: {initMillis: 50, meanTurnMillis: 100, bankSeconds: 140, peakRam: 256},
    };
    const enriched = arena.enrichMatchView(tmpDir, {
      id: 'rby-0000001',
      ladderId: 'gen1ou20261109',
      ladderName: 'RBY',
      slot: 'rby',
      format: 'gen1ou',
      teamMode: 'harvested',
      ladderStatus: 'settling',
      seed: '1,2,3,4',
      p1: {
        slug: 'a',
        name: 'A',
        version: '1.0.0',
        initMillis: 50,
        meanTurnMillis: 100,
        peakRam: 256,
      },
      p2: {
        slug: 'b',
        name: 'B',
        version: '1.0.0',
        initMillis: 50,
        meanTurnMillis: 100,
        peakRam: 256,
      },
      games: [game, {...game, gameNumber: 2 as const}],
      category: 'WW',
      completedAt: 1_760_000_000,
    });
    expect(enriched.ladderHref).toBe('/arena/ladders/gen1ou20261109/');
  });
});

describe('pkmn CLI commands', () => {
  let db: Database;
  let logs: string[];
  let vZeroId: number;
  let vFpId: number;
  const log = (line: string) => logs.push(line);

  beforeEach(() => {
    logs = [];
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
    syncQualifiedProjects(db, undefined, 1_760_000_000);

    const zeroAgent = db.getAgentBySlug('0-error')!;
    const fpAgent = db.getAgentBySlug('foul-play')!;
    vZeroId = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_100,
    }).id;
    vFpId = db.createSubmission({
      agentId: fpAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_100,
    }).id;
    db.applySubmissionStatus({versionId: vZeroId, smokeStatus: 'passed', now: 1_760_000_110});
    db.applySubmissionStatus({versionId: vFpId, smokeStatus: 'passed', now: 1_760_000_110});
  });

  afterEach(() => {
    db.close();
  });

  test('refund-cooldown clears active 14-day submission cooldown', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    db.db.prepare(
      'UPDATE ladder_entries SET se = 20, matches = 30, ranked_at = 1760000150'
    ).run();
    expect(db.computeAgentSubmissionStatus(zeroAgent.id, 1_760_000_200).reason)
      .toContain('14-day cooldown');

    await runPkmnCli(['refund-cooldown', '0-error'], {db, now: 1_760_000_250, log});
    expect(db.computeAgentSubmissionStatus(zeroAgent.id, 1_760_000_260).canSubmit).toBe(true);
  });

  test('set-smoke-cadence persists custom per-cycle, interval, or pause settings', async () => {
    expect(db.getSmokeCadence()).toEqual({maxPerCycle: 1, everyCycles: 1});

    await runPkmnCli(['set-smoke-cadence', '1', '--every', '5'], {db, now: 1_760_000_250, log});
    expect(db.getSmokeCadence()).toEqual({maxPerCycle: 1, everyCycles: 5});
    expect(logs[logs.length - 1]).toContain('max 1 every 5 cycles');

    await runPkmnCli(['set-smoke-cadence', '3'], {db, now: 1_760_000_260, log});
    expect(db.getSmokeCadence()).toEqual({maxPerCycle: 3, everyCycles: 1});
    expect(logs[logs.length - 1]).toContain('max 3 per cycle');

    await runPkmnCli(['set-smoke-cadence', '0'], {db, now: 1_760_000_270, log});
    expect(db.getSmokeCadence()).toEqual({maxPerCycle: 0, everyCycles: 1});
    expect(logs[logs.length - 1]).toContain('Paused ladder smoke tests');
  });

  test('set-smoke-cadence rejects negative counts or non-positive intervals', async () => {
    await expect(runPkmnCli(['set-smoke-cadence', '-1'], {db, log})).rejects.toThrow(
      /Invalid <per-cycle>/
    );
    await expect(runPkmnCli(['set-smoke-cadence', '1', '--every', '0'], {db, log})).rejects.toThrow(
      /Invalid --every/
    );
  });

  test('quarantine or unquarantine toggles version active entries', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    await runPkmnCli(
      ['quarantine', '0-error', '1.0.0', '--reason', 'OOM in match 12'],
      {db, now: 1_760_000_300, log}
    );
    expect(db.getVersionById(vZeroId)!.smokeStatus).toBe('quarantined');
    expect(db.getActiveEntriesForAgent(zeroAgent.id)).toHaveLength(0);

    await runPkmnCli(['unquarantine', '0-error', '1.0.0'], {db, now: 1_760_000_350, log});
    expect(db.getVersionById(vZeroId)!.smokeStatus).toBe('passed');
    expect(db.getActiveEntriesForAgent(zeroAgent.id)).toHaveLength(1);
  });

  test('set-anchor pins chosen entry to 1500 Elo', async () => {
    db.recordCompletedMatch({
      match: {
        id: 'gen1ou-0000000001',
        ladderId: 'gen1ou20261109',
        p1VersionId: vZeroId,
        p2VersionId: vFpId,
        seed: 'sodium,1',
        game1Outcome: 'W',
        game2Outcome: 'W',
        category: 'WW',
        game1Turns: 25,
        game2Turns: 27,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 800,
        p1Game2PeakRam: 800,
        p2Game1PeakRam: 900,
        p2Game2PeakRam: 900,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 140,
        p2Game2BankSeconds: 140,
        p1Game1MeanTurnMillis: 200,
        p1Game2MeanTurnMillis: 200,
        p2Game1MeanTurnMillis: 200,
        p2Game2MeanTurnMillis: 200,
        completedAt: 1_760_000_400,
      },
    });
    await runPkmnCli(
      ['set-anchor', 'gen1ou20261109', 'foul-play', '1.0.0'],
      {db, now: 1_760_000_410, log}
    );
    const fpRow = db.db.prepare(
      'SELECT elo, is_anchor FROM ladder_entries WHERE version_id = ?'
    ).get(vFpId) as {elo: number; is_anchor: number};
    expect(fpRow.is_anchor).toBe(1);
    expect(fpRow.elo).toBeCloseTo(1500, 5);
  });

  test('rotate-ladder transitions outgoing season to settling and stages successor', async () => {
    await runPkmnCli(
      [
        'rotate-ladder',
        'gen9championsvgc2026regmc',
        '--name',
        'VGC 2026 Reg M-C',
        '--new',
        'gen9championsvgc2026regmd',
      ],
      {db, now: 1_760_000_500, log}
    );
    const oldVgc = db.getLadder('gen9championsvgc2026regmc')!;
    const newVgc = db.getLadder('gen9championsvgc2026regmd')!;
    expect(oldVgc.status).toBe('settling');
    expect(db.isLadderSettled(oldVgc)).toBe(true);
    expect(oldVgc.name).toBe('VGC 2026 Reg M-C');
    expect(oldVgc.slot).toBe('vgc');
    expect(newVgc.status).toBe('upcoming');
    expect(newVgc.name).toBe('VGC');
    expect(newVgc.teams).toBe(20);
  });

  test('rotate-ladder keeps settled season in settling until manually archived', async () => {
    const metaAgent = db.getAgentBySlug('metamon')!;
    const vMeta = db.createSubmission({
      agentId: metaAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/meta-1.0.0.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_510,
    });
    db.applySubmissionStatus({versionId: vMeta.id, smokeStatus: 'passed', now: 1_760_000_520});
    db.setLadderAnchor('gen1ou20261109', 'foul-play', '1.0.0', 1_760_000_525);

    await runPkmnCli(
      [
        'rotate-ladder',
        'gen1ou20261109',
        '--name',
        'RBY (Nov 2026)',
        '--new',
        'gen1ou20270101',
      ],
      {db, now: 1_760_000_530, log}
    );
    expect(db.getLadder('gen1ou20261109')!.status).toBe('settling');
    expect(db.isLadderSettled(db.getLadder('gen1ou20261109')!)).toBe(false);
    expect(db.getLadder('gen1ou20270101')!.status).toBe('upcoming');

    let settled = false;
    for (let i = 1; i <= 90 && !settled; i++) {
      const pairs: Array<[number, number]> = [
        [vMeta.id, vFpId],
        [vZeroId, vFpId],
        [vMeta.id, vZeroId],
      ];
      const [p1VersionId, p2VersionId] = pairs[(i - 1) % pairs.length];
      const win = i % 2 === 0;
      const res = db.recordCompletedMatch({
        match: {
          id: `gen1ou-settle-${String(i).padStart(4, '0')}`,
          ladderId: 'gen1ou20261109',
          p1VersionId,
          p2VersionId,
          seed: `sodium,${i}`,
          game1Outcome: win ? 'W' : 'L',
          game2Outcome: win ? 'W' : 'L',
          category: win ? 'WW' : 'LL',
          game1Turns: 30,
          game2Turns: 30,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 700,
          p1Game2PeakRam: 700,
          p2Game1PeakRam: 900,
          p2Game2PeakRam: 900,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1MeanTurnMillis: 200,
          p1Game2MeanTurnMillis: 200,
          p2Game1MeanTurnMillis: 200,
          p2Game2MeanTurnMillis: 200,
          completedAt: 1_760_000_600 + i,
        },
      });
      expect(res.archivedLadder).toBe(false);
      settled = db.isLadderSettled(db.getLadder('gen1ou20261109')!);
    }
    expect(settled).toBe(true);
    expect(db.getLadder('gen1ou20261109')!.status).toBe('settling');

    await runPkmnCli(
      ['set-ladder-status', 'gen1ou20261109', 'archived'],
      {db, now: 1_760_000_900, log}
    );
    expect(db.getLadder('gen1ou20261109')!.status).toBe('archived');
  });

  test('weight-ladder assigns target ladder share', async () => {
    await runPkmnCli(['weight-ladder', 'gen1ou20261109', '50'], {db, now: 1_760_000_550, log});
    expect(db.getLadderWeights()).toEqual({gen1ou20261109: 50});
  });

  test('weight-ladder prints configured ladder shares', async () => {
    db.setLadderWeights({gen1ou20261109: 50}, 1_760_000_550);
    await runPkmnCli(['weight-ladder'], {db, now: 1_760_000_555, log});
    expect(logs.join('\n')).toContain('gen1ou20261109');
    expect(logs.join('\n')).toContain('50%');
  });

  test('weight-ladder clear removes all ladder shares', async () => {
    db.setLadderWeights({gen1ou20261109: 100}, 1_760_000_550);
    await runPkmnCli(['weight-ladder', 'clear'], {db, now: 1_760_000_560, log});
    expect(db.getLadderWeights()).toEqual({});
  });

  test('weight-agent assigns per-ladder entrant shares', async () => {
    const active = db.getLeaderboardEntries('gen1ou20261109').filter(
      e => e.role === 'champion' || e.role === 'challenger'
    );
    expect(active.length).toBeGreaterThanOrEqual(2);
    const [e0, e1] = active;

    await runPkmnCli(
      [
        'weight-agent',
        'rby',
        `${e0.agentSlug}@${e0.version}`,
        '70',
        `${e1.agentSlug}@${e1.version}`,
        '30',
      ],
      {db, now: 1_760_000_550, log}
    );
    expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({
      [e0.versionId]: 70,
      [e1.versionId]: 30,
    });
  });

  test('weight-agent clear removes per-ladder entrant shares', async () => {
    const active = db.getLeaderboardEntries('gen1ou20261109').filter(
      e => e.role === 'champion' || e.role === 'challenger'
    );
    db.setLadderAgentWeights('gen1ou20261109', {[active[0].versionId]: 70});
    await runPkmnCli(['weight-agent', 'rby', 'clear'], {db, now: 1_760_000_560, log});
    expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({});
  });

  test('session mints valid cookie bound to developer numeric GitHub ID', async () => {
    db.linkDeveloperGitHubId('pre', 987654);
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = AUTH_CFG.sessionSecret;
    try {
      await runPkmnCli(
        ['session', '--github', 'pre'],
        {db, now: 1_760_000_610, log}
      );
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
    const sessionLine = logs[logs.length - 1];
    expect(sessionLine).toContain('pkmn_session=');
    const rawTok = decodeURIComponent(sessionLine.slice('pkmn_session='.length));
    const verified = auth.verifyToken<auth.Session>(rawTok, AUTH_CFG.sessionSecret, 1_760_000_610);
    expect(verified?.github).toEqual({id: 987654, login: 'pre'});
  });

  test('parseArgs keeps positional arguments after boolean flags', () => {
    const parsedCli = parseArgs(['reassign-developer', '--offline', 'pre', '--none']);
    expect(parsedCli.positional).toEqual(['reassign-developer', 'pre']);
    expect(parsedCli.flags.get('offline')).toBe('true');
    expect(parsedCli.flags.get('none')).toBe('true');
  });

  test('parseArgs preserves multi-digit negative numbers as single positionals', () => {
    const parsedCli = parseArgs(['set-smoke-cadence', '-10']);
    expect(parsedCli.positional).toEqual(['set-smoke-cadence', '-10']);
  });

  test('parseArgs honors explicit false values on inline boolean flags', () => {
    const parsedCli = parseArgs(['replay-ratings', '--dry-run=false']);
    expect(parsedCli.flags.has('dry-run')).toBe(false);
    expect(() => parseArgs(['replay-ratings', '--dry-run=maybe'])).toThrow(/Invalid boolean/);
  });

  test('extractGlobalCliFlags accepts negative relative durations after --now', () => {
    const extracted = extractGlobalCliFlags(['seed', '--now', '-2d', 'vgc']);
    expect(extracted.now).toBe('-2d');
    expect(extracted.remaining).toEqual(['seed', 'vgc']);
  });

  test('create-tournament rejects unsafe IDs or unknown Showdown formats', async () => {
    await expect(runPkmnCli(
      [
        'create-tournament', '../bad', '--name', 'Bad', '--format', 'gen1ou',
        '--version', '0.11.0', '--starts', '2026-12-01T00:00:00Z',
      ],
      {db, now: 1_760_000_615, log}
    )).rejects.toThrow(/Invalid tournament ID/);

    await expect(runPkmnCli(
      [
        'create-tournament', '4', '--name', 'Bad Fmt', '--format', 'notarealformat99',
        '--version', '0.11.0', '--starts', '2026-12-01T00:00:00Z',
      ],
      {db, now: 1_760_000_615, log}
    )).rejects.toThrow(/Unknown Pokémon Showdown format/);
  });

  test('lookup-smogon prints resolved canonical <slug>.<id>', async () => {
    await runPkmnCli(['lookup-smogon', 'pre'], {
      log,
      lookupSmogon: () => Promise.resolve({
        id: 10544,
        username: 'pre',
        slug: 'pre.10544',
        url: 'https://www.smogon.com/forums/members/pre.10544/',
        banned: false,
      }),
    });
    expect(logs[logs.length - 1]).toContain('pre.10544');
  });

  test('manages tournament creation, seeding, running, or completion lifecycle', async () => {
    const zeroAgent = db.getAgentBySlug('0-error')!;
    await runPkmnCli(
      [
        'create-tournament',
        '3',
        '--name',
        'Tournament #3: Gen 1 OU',
        '--format',
        'gen1ou',
        '--version',
        '0.11.0',
        '--games',
        '8',
        '--superfinal',
        '20',
        '--max-entrants',
        '20',
        '--tables',
        '2',
        '--starts',
        '2026-12-01T00:00:00Z',
      ],
      {db, now: 1_760_000_620, log}
    );
    const createdTourney = db.getTournament('3');
    expect(createdTourney?.status).toBe('scheduled');
    expect(createdTourney?.superfinalPoints).toBe(20);
    expect(createdTourney?.maxEntrants).toBe(20);

    const tSub = db.createSubmission({
      agentId: zeroAgent.id,
      version: '1.0.0-t3',
      package: 'oci',
      url: 'ghcr.io/pkmn/0-error:1.0.0-t3',
      sha256: SHA,
      ladderIds: [],
      tournamentIds: ['3'],
      now: 1_760_000_630,
    });
    expect(db.getPendingSubmissions().find(s => s.versionId === tSub.id)?.tournaments)
      .toEqual(['3']);
    db.applySubmissionStatus({versionId: tSub.id, smokeStatus: 'passed', now: 1_760_000_635});
    expect(db.getTournamentEntrants('3').map(e => e.agentSlug)).toEqual(['0-error']);

    await expect(
      runPkmnCli(
        ['seed-tournament', '3', '--ladder', 'gen1ou20261109'],
        {db, now: 1_760_000_640, log}
      )
    ).rejects.toThrow(/Unknown flag "--ladder"/);

    await runPkmnCli(
      ['seed-tournament', '3'],
      {db, now: 1_760_000_640, log}
    );
    expect(db.getTournamentEntrants('3')[0].seed).toBe(1);

    await runPkmnCli(['set-tournament-status', '3', 'running'], {db, now: 1_760_000_650, log});
    expect(db.getRunningTournament()?.id).toBe('3');

    await runPkmnCli(['set-tournament-status', '3', 'completed'], {db, now: 1_760_000_700, log});
    expect(db.getRunningTournament()).toBeUndefined();
    expect(db.getTournament('3')?.completedAt).toBe(1_760_000_700);
  });
});

describe('Arena binary archive uploads', () => {
  let tmpDir: string;
  let db: Database;
  let ctrl: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};
  let events: string[];
  const archiveBytes = Buffer.from('28b52ffd-mock-tar-zst-archive-payload', 'utf8');
  const expectedSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-archive-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(
      `${LADDERS_YAML}\n- name: RAND\n  format: gen9randombattle\n  version: '0.11.0'\n` +
        '  id: gen9randombattle20261109\n  team: random\n  status: active\n',
      1_700_000_000
    );
    syncQualifiedProjects(db, tmpDir, 1_700_000_000);
    db.upsertTournament({
      id: '3',
      name: 'Tournament #3: VGC 2026 Reg M-C OTS BO3',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      gamesPerMatchup: 18,
      parallelTables: 4,
      hardware: 'GCP L4 Spot',
      status: 'running',
      startsAt: 1_700_000_100,
    });
    events = [];
    const app = polka();
    ctrl = arena.register(app, {
      db,
      auth: new auth.Auth({db, config: AUTH_CFG}),
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      onUpdate: reason => {
        events.push(reason);
      },
    });
    srv = await startTestServer(app);
  });

  afterEach(async () => {
    ctrl.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  const putBinary = async (route: string, shaHeader?: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${ARENA_SECRET}`,
      'Content-Type': 'application/zstd',
    };
    if (shaHeader) headers['X-Content-SHA256'] = shaHeader;
    const res = await fetch(`${srv.baseUrl}${route}`, {method: 'PUT', headers, body: archiveBytes});
    return {status: res.status, data: await res.json() as Record<string, unknown>};
  };

  test('rejects PUT /api/arena/ladders/:id/archive on non-pools ladders', async () => {
    db.setLadderStatus('gen1ou20261109', 'archived', 1_700_000_600);
    const badHarvested = await putBinary('/api/arena/ladders/gen1ou20261109/archive');
    expect(badHarvested.status).toBe(400);
    expect(String(badHarvested.data.error)).toMatch(/team-pool \(pools\)/);
  });

  test('gates PUT /api/arena/ladders/:id/archive on closed pools status', async () => {
    expect((await putBinary('/api/arena/ladders/gen9championsvgc2026regmc/archive')).status)
      .toBe(409);

    db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_700);
    const okSettling = await putBinary(
      '/api/arena/ladders/gen9championsvgc2026regmc/archive',
      expectedSha
    );
    expect(okSettling.status).toBe(200);
    expect(okSettling.data.archiveHref).toBe(
      '/arena/ladders/gen9championsvgc2026regmc/gen9championsvgc2026regmc-logs.tar.zst'
    );

    db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_700_000_800);
    const okArchived = await putBinary(
      '/api/arena/ladders/gen9championsvgc2026regmc/archive',
      expectedSha
    );
    expect(okArchived.status).toBe(200);
    expect(events).toEqual(['archive-published', 'archive-published']);
  });

  test('stages pools match logs privately until the ladder enters settling', async () => {
    const fp = db.getAgentBySlug('foul-play')!;
    const zero = db.getAgentBySlug('0-error')!;
    const vFp = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-vgc.tar.zst',
      sha256: 'c'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    const vZero = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/zero-vgc.tar.zst',
      sha256: 'd'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: 1_700_000_020});
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_700_000_020});

    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    await client.completeMatch({
      match: {
        id: 'vgc-0000077',
        ladderId: 'gen9championsvgc2026regmc',
        p1VersionId: vFp.id,
        p2VersionId: vZero.id,
        seed: '1,2,3,77',
        p1TeamLabel: 'P1:aabbccddeeff',
        p2TeamLabel: '112233445566',
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 8,
        game2Turns: 10,
        game1EndReason: 'win',
        game2EndReason: 'win',
        p1Game1PeakRam: 900,
        p1Game2PeakRam: 900,
        p2Game1PeakRam: 920,
        p2Game2PeakRam: 920,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 138,
        p2Game1BankSeconds: 135,
        p2Game2BankSeconds: 130,
        p1Game1MeanTurnMillis: 210,
        p1Game2MeanTurnMillis: 210,
        p2Game1MeanTurnMillis: 220,
        p2Game2MeanTurnMillis: 220,
        completedAt: 1_700_000_750,
      },
      game1Log: JSON.stringify({
        log: ['|player|p1|Foul Play|1', '|player|p2|0 ERROR|2', '|win|Foul Play'],
      }),
      game2Log: JSON.stringify({
        log: ['|player|p1|0 ERROR|1', '|player|p2|Foul Play|2', '|win|0 ERROR'],
      }),
    });

    const pubDir = path.join(tmpDir, 'arena', 'ladders', 'gen9championsvgc2026regmc');
    const privDir = path.join(tmpDir, 'arena', 'ladders', '.private', 'gen9championsvgc2026regmc');
    expect(fs.existsSync(pubDir)).toBe(false);
    expect(fs.existsSync(path.join(privDir, 'vgc-0000077a.log.json'))).toBe(true);
    expect(fs.existsSync(path.join(privDir, 'vgc-0000077b.log.json'))).toBe(true);
    const activeDoc = ctrl.getLiveDocument(1_700_000_760);
    expect(activeDoc.recentMatches[0].games[0].logHref).toBeUndefined();
    expect(activeDoc.recentMatches[0].p1.teamLabel).toBe('P1');
    expect(activeDoc.recentMatches[0].p1.teamAuthor).toBeUndefined();
    expect(activeDoc.recentMatches[0].p2.teamLabel).toBeUndefined();
    expect(activeDoc.recentMatches[0].p2.teamAuthor).toBeUndefined();
    expect(JSON.stringify(activeDoc)).not.toContain('aabbccddeeff');
    expect(JSON.stringify(activeDoc)).not.toContain('112233445566');

    db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_800);
    const doc = ctrl.getLiveDocument(1_700_000_810);
    expect(doc.recentMatches[0].p1.teamLabel).toBe('P1:aabbccddeeff');
    expect(doc.recentMatches[0].p1.teamAuthor).toBe('Foul Play');
    expect(doc.recentMatches[0].p2.teamLabel).toBe('112233445566');
    expect(doc.recentMatches[0].games[0].logHref).toBe(
      '/arena/ladders/gen9championsvgc2026regmc/vgc-0000077a.log.json'
    );
    expect(doc.recentMatches[0].games[1].logHref).toBe(
      '/arena/ladders/gen9championsvgc2026regmc/vgc-0000077b.log.json'
    );
    expect(fs.existsSync(privDir)).toBe(false);
    expect(fs.existsSync(path.join(pubDir, 'vgc-0000077a.log.json'))).toBe(true);
  });

  test('streams live viewer with team labels on settling pools heartbeats', async () => {
    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_700);
    await client.sendHeartbeat({
      heartbeatSeq: 1,
      matchId: 'vgc-live-settling',
      ladderId: 'gen9championsvgc2026regmc',
      format: 'gen9championsvgc2026regmc',
      game: 1,
      phase: 'battle',
      turn: 3,
      activeSlot: 'p1',
      startedAt: 1_700_000_710,
      turnStartedAt: 1_700_000_720,
      turnBudgetSeconds: 55,
      incrementSeconds: 0,
      p1: {
        slug: 'foul-play',
        name: 'Foul Play',
        version: '1.0.0',
        bankSeconds: 400,
        lastTurnMillis: 123,
        meanTurnMillis: 111,
        ram: 513,
        team: 'P1:aabbccddeeff',
        info: {win: 0.6123, depth: 8},
      },
      p2: {
        slug: '0-error',
        name: '0 ERROR',
        version: '1.0.0',
        bankSeconds: 390,
        lastTurnMillis: 234,
        meanTurnMillis: 222,
        ram: 615,
        team: '112233445566',
        info: {win: 0.3877, depth: 6},
      },
      viewer: {
        lines: ['|player|p1|Foul Play|1', '|player|p2|0 ERROR|2', '|turn|3'],
      },
      winHistory: [{turn: 3, p1: 0.6123, p2: 0.3877}],
    });
    const doc = ctrl.getLiveDocument(1_700_000_725);
    expect(doc.live?.coarseTelemetry).toBeUndefined();
    expect(doc.live?.viewer?.lines).toContain('|turn|3');
    expect(doc.live?.p1.team).toBe('P1:aabbccddeeff');
    expect(doc.live?.p1.teamAuthor).toBe('Foul Play');
    expect(doc.live?.p2.team).toBe('112233445566');
    expect(doc.live?.p1.lastTurnMillis).toBe(123);
    expect(doc.live?.p1.info).toEqual({win: 0.6123, depth: 8});
  });

  test('reports unpublished settling pools ladders on GET /api/arena/ladders', async () => {
    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    expect((await client.getPlayableLadders()).unpublishedPoolsLadders).toEqual([]);

    db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_700);
    expect((await client.getPlayableLadders()).unpublishedPoolsLadders).toEqual([
      'gen9championsvgc2026regmc',
    ]);

    await putBinary('/api/arena/ladders/gen9championsvgc2026regmc/archive', expectedSha);
    expect((await client.getPlayableLadders()).unpublishedPoolsLadders).toEqual([]);
  });

  test('reports archived pools ladders on GET /api/arena/ladders', async () => {
    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    expect((await client.getPlayableLadders()).archivedPoolsLadders).toEqual([]);

    db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_700);
    await putBinary('/api/arena/ladders/gen9championsvgc2026regmc/archive', expectedSha);
    expect((await client.getPlayableLadders()).archivedPoolsLadders).toEqual([]);

    db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_700_000_800);
    const snap = await client.getPlayableLadders();
    expect(snap.unpublishedPoolsLadders).toEqual([]);
    expect(snap.archivedPoolsLadders).toEqual(['gen9championsvgc2026regmc']);
  });

  test('exposes non-zero weight epochs on GET /api/arena/ladders', async () => {
    const fp = db.getAgentBySlug('foul-play')!;
    const zero = db.getAgentBySlug('0-error')!;
    const vFp = db.createSubmission({
      agentId: fp.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-w.tar.zst',
      sha256: 'e'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    const vZero = db.createSubmission({
      agentId: zero.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/zero-w.tar.zst',
      sha256: 'f'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: 1_700_000_020});
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_700_000_020});
    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    await client.completeMatch({
      match: {
        id: 'rand-weight-epoch-1',
        ladderId: 'gen9randombattle20261109',
        p1VersionId: vFp.id,
        p2VersionId: vZero.id,
        seed: '1,2,3,88',
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 8,
        game2Turns: 9,
        game1EndReason: 'win',
        game2EndReason: 'win',
        p1Game1PeakRam: 200,
        p1Game2PeakRam: 200,
        p2Game1PeakRam: 200,
        p2Game2PeakRam: 200,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 140,
        p2Game2BankSeconds: 140,
        p1Game1MeanTurnMillis: 100,
        p1Game2MeanTurnMillis: 100,
        p2Game1MeanTurnMillis: 100,
        p2Game2MeanTurnMillis: 100,
        completedAt: 1_700_000_740,
      },
      game1Log: JSON.stringify({log: ['|win|Foul Play']}),
      game2Log: JSON.stringify({log: ['|win|0 ERROR']}),
    });

    const before = await client.getPlayableLadders();
    expect(before.globalMatchCount).toBe(1);
    expect(before.ladders.find(l => l.id === 'gen9randombattle20261109')?.matchmakingWeight)
      .toBeUndefined();

    db.setLadderWeights({gen9randombattle20261109: 50}, 1_700_000_750);
    db.setLadderAgentWeights('gen9randombattle20261109', {[vFp.id]: 70});
    const weighted = await client.getPlayableLadders();
    const rand = weighted.ladders.find(l => l.id === 'gen9randombattle20261109')!;
    expect(rand.matchmakingWeight).toBe(50);
    expect(rand.agentWeightEpoch).toBe(1);
    expect(rand.entries.find(e => e.versionId === vFp.id)?.matchmakingWeight).toBe(70);
    expect(weighted.globalMatchCount).toBe(1);
    expect(weighted.ladderWeightEpoch).toBe(1);

    db.clearLadderWeights(1_700_000_760);
    const cleared = await client.getPlayableLadders();
    expect(cleared.ladders.find(l => l.id === 'gen9randombattle20261109')?.matchmakingWeight)
      .toBeUndefined();
  });

  test('accepts PUT /api/arena/ladders/:id/archive on active random ladders', async () => {
    const okRand = await putBinary(
      '/api/arena/ladders/gen9randombattle20261109/archive',
      expectedSha
    );
    expect(okRand.status).toBe(200);
    expect(okRand.data.archiveHref).toBe(
      '/arena/ladders/gen9randombattle20261109/gen9randombattle20261109-logs.tar.zst'
    );
    expect(okRand.data.teamsHref).toBeUndefined();
    expect(
      fs.readFileSync(
        path.join(
          tmpDir,
          'arena',
          'ladders',
          'gen9randombattle20261109',
          'gen9randombattle20261109-logs.tar.zst'
        )
      )
    ).toEqual(archiveBytes);
  });

  test('streams live lines on random ladder heartbeats while omitting harvested lines',
    async () => {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen9randombattle-0000001',
        ladderId: 'gen9randombattle20261109',
        format: 'gen9randombattle',
        game: 1,
        turn: 3,
        activeSlot: 'p1',
        turnStartedAt: 1_700_000_900,
        turnBudgetSeconds: 140,
        incrementSeconds: 5,
        viewer: {lines: ['|player|p1|0 ERROR|1', '|player|p2|Foul Play|2', '|turn|3']},
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 140,
          lastTurnMillis: 200,
          meanTurnMillis: 200,
          ram: 800,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 140,
          lastTurnMillis: 200,
          meanTurnMillis: 200,
          ram: 800,
        },
      });
      expect(ctrl.getLiveDocument(1_700_000_905).live?.viewer?.lines).toEqual([
        '|player|p1|0 ERROR|1',
        '|player|p2|Foul Play|2',
        '|turn|3',
      ]);

      await client.sendHeartbeat({
        heartbeatSeq: 2,
        matchId: 'gen1ou-0000002',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 2,
        activeSlot: 'p1',
        turnStartedAt: 1_700_000_906,
        turnBudgetSeconds: 140,
        incrementSeconds: 5,
        viewer: {lines: ['|player|p1|0 ERROR|1']},
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 140,
          lastTurnMillis: 200,
          meanTurnMillis: 200,
          ram: 800,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 140,
          lastTurnMillis: 200,
          meanTurnMillis: 200,
          ram: 800,
        },
      });
      expect(ctrl.getLiveDocument(1_700_000_907).live?.viewer).toBeUndefined();
    });

  test('writes per-game replay logs on random ladder match-complete', async () => {
    const fp = db.getAgentBySlug('foul-play')!;
    const zero = db.getAgentBySlug('0-error')!;
    const vFp = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    const vZero = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/zero.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen9randombattle20261109'],
      now: 1_700_000_010,
    });
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: 1_700_000_020});
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_700_000_020});

    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    await client.completeMatch({
      match: {
        id: 'gen9randombattle-0000042',
        ladderId: 'gen9randombattle20261109',
        p1VersionId: vFp.id,
        p2VersionId: vZero.id,
        seed: '1,2,3,42',
        game1Outcome: 'W',
        game2Outcome: 'L',
        category: 'WL',
        game1Turns: 18,
        game2Turns: 21,
        game1EndReason: 'win',
        game2EndReason: 'win',
        p1Game1PeakRam: 800,
        p1Game2PeakRam: 800,
        p2Game1PeakRam: 820,
        p2Game2PeakRam: 820,
        p1Game1BankSeconds: 130,
        p1Game2BankSeconds: 128,
        p2Game1BankSeconds: 125,
        p2Game2BankSeconds: 120,
        p1Game1MeanTurnMillis: 240,
        p1Game2MeanTurnMillis: 240,
        p2Game1MeanTurnMillis: 250,
        p2Game2MeanTurnMillis: 250,
        completedAt: 1_700_000_950,
      },
      game1Log: JSON.stringify({
        log: ['|player|p1|Foul Play|1', '|player|p2|0 ERROR|2', '|win|Foul Play'],
      }),
      game2Log: JSON.stringify({
        log: ['|player|p1|0 ERROR|1', '|player|p2|Foul Play|2', '|win|0 ERROR'],
      }),
    });

    const doc = ctrl.getLiveDocument(1_700_000_960);
    expect(doc.recentMatches[0].games[0].logHref).toBe(
      '/arena/ladders/gen9randombattle20261109/gen9randombattle-0000042a.log.json'
    );
    expect(doc.recentMatches[0].games[1].logHref).toBe(
      '/arena/ladders/gen9randombattle20261109/gen9randombattle-0000042b.log.json'
    );
  });
});

describe('GET /api/battles.json pagination', () => {
  let tmpDir: string;
  let db: Database;
  let handle: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-battles-page-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_700_000_000);
    syncQualifiedProjects(db, tmpDir, 1_700_000_000);

    const fp = db.getAgentBySlug('foul-play')!;
    const zero = db.getAgentBySlug('0-error')!;
    const vFp = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_700_000_010,
    });
    const vZero = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/zero.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_700_000_010,
    });
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: 1_700_000_020});
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_700_000_020});

    for (let i = 1; i <= 5; i++) {
      db.recordCompletedMatch({
        match: {
          id: `m-00${i}`,
          ladderId: i % 2 === 0 ? 'gen9championsvgc2026regmc' : 'gen1ou20261109',
          p1VersionId: vFp.id,
          p2VersionId: vZero.id,
          seed: `1,2,3,${i}`,
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 20 + i,
          game2Turns: 22 + i,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 900,
          p1Game2PeakRam: 900,
          p2Game1PeakRam: 950,
          p2Game2PeakRam: 950,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 138,
          p2Game1BankSeconds: 136,
          p2Game2BankSeconds: 132,
          p1Game1MeanTurnMillis: 300,
          p1Game2MeanTurnMillis: 300,
          p2Game1MeanTurnMillis: 320,
          p2Game2MeanTurnMillis: 320,
          completedAt: 1_700_000_100 + i * 10,
        },
      });
    }

    const app = polka();
    handle = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      now: () => 1_700_000_999,
    });
    srv = await startTestServer(app);
  });

  afterAll(async () => {
    handle.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('paginates completed matches with per-slot counts', async () => {
    const p1 = await (await fetch(`${srv.baseUrl}/api/battles.json?page=1&limit=2`)).json() as {
      page: number;
      total: number;
      totalPages: number;
      hasPrev: boolean;
      hasNext: boolean;
      countsBySlot: Record<string, number>;
      matches: Array<{id: string}>;
    };
    expect(p1.page).toBe(1);
    expect(p1.total).toBe(5);
    expect(p1.totalPages).toBe(3);
    expect(p1.hasPrev).toBe(false);
    expect(p1.hasNext).toBe(true);
    expect(p1.countsBySlot).toEqual({all: 5, rby: 3, vgc: 2});
    expect(p1.matches.map(m => m.id)).toEqual(['m-005', 'm-004']);

    const p3 = await (await fetch(`${srv.baseUrl}/api/battles.json?page=3&limit=2`)).json() as {
      hasPrev: boolean;
      hasNext: boolean;
      matches: Array<{id: string}>;
    };
    expect(p3.hasPrev).toBe(true);
    expect(p3.hasNext).toBe(false);
    expect(p3.matches.map(m => m.id)).toEqual(['m-001']);
  });

  test('filters /api/battles.json by ladder slot or single match ID', async () => {
    const vgcOnly = await (
      await fetch(`${srv.baseUrl}/api/battles.json?slot=vgc&page=1&limit=10`)
    ).json() as {total: number; matches: Array<{id: string}>};
    expect(vgcOnly.total).toBe(2);
    expect(vgcOnly.matches.map(m => m.id)).toEqual(['m-004', 'm-002']);

    const byId = await fetch(`${srv.baseUrl}/api/battles.json?id=m-003`);
    expect(byId.status).toBe(200);
    expect(((await byId.json()) as {match: {id: string}}).match.id).toBe('m-003');
  });

  test('returns 404 or 400 on missing match IDs or invalid query parameters', async () => {
    expect((await fetch(`${srv.baseUrl}/api/battles.json?id=missing`)).status).toBe(404);
    expect((await fetch(`${srv.baseUrl}/api/battles.json?slot=bogus`)).status).toBe(400);
    expect((await fetch(`${srv.baseUrl}/api/battles.json?page=0`)).status).toBe(400);
  });

  test('filters GET /api/battles.json head-to-head pairings via vs query parameter', async () => {
    const vsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-battles-vs-'));
    const vsDb = new Database(':memory:');
    vsDb.syncLaddersFromYaml(LADDERS_YAML, 1_700_000_000);
    syncQualifiedProjects(vsDb, vsDir, 1_700_000_000);
    vsDb.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run('gen1ou20261109');

    const fp = vsDb.getAgentBySlug('foul-play')!;
    const zero = vsDb.getAgentBySlug('0-error')!;
    const meta = vsDb.getAgentBySlug('metamon')!;
    const mkSub = (agentId: number, tag: string) => {
      const sub = vsDb.createSubmission({
        agentId,
        version: '1.0.0',
        package: 'bundle',
        url: `https://example.com/${tag}.tar.zst`,
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_010,
      });
      vsDb.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_700_000_020});
      return sub.id;
    };
    const vFp = mkSub(fp.id, 'fp');
    const vZero = mkSub(zero.id, 'zero');
    const vMeta = mkSub(meta.id, 'meta');

    const record = (id: string, p1VersionId: number, p2VersionId: number, ts: number) => {
      vsDb.recordCompletedMatch({
        match: {
          id,
          ladderId: 'gen1ou20261109',
          p1VersionId,
          p2VersionId,
          seed: `1,2,3,${ts}`,
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 20,
          game2Turns: 22,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 900,
          p1Game2PeakRam: 900,
          p2Game1PeakRam: 900,
          p2Game2PeakRam: 900,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1MeanTurnMillis: 250,
          p1Game2MeanTurnMillis: 250,
          p2Game1MeanTurnMillis: 250,
          p2Game2MeanTurnMillis: 250,
          completedAt: ts,
        },
      });
    };

    record('m-fp-zero', vFp, vZero, 1_700_000_110);
    record('m-fp-meta', vFp, vMeta, 1_700_000_120);
    record('m-zero-meta', vZero, vMeta, 1_700_000_130);

    const vsApp = polka();
    const vsHandle = arena.register(vsApp, {
      db: vsDb,
      arenaSecret: ARENA_SECRET,
      publicDir: vsDir,
      now: () => 1_700_000_999,
    });
    const vsSrv = await startTestServer(vsApp);

    try {
      const h2h = await (
        await fetch(`${vsSrv.baseUrl}/api/battles.json?agent=foul-play&vs=0-error`)
      ).json() as {
        total: number;
        agentSlug: string;
        opponentSlug: string;
        matches: Array<{id: string}>;
      };
      expect(h2h.total).toBe(1);
      expect(h2h.agentSlug).toBe('foul-play');
      expect(h2h.opponentSlug).toBe('0-error');
      expect(h2h.matches.map(m => m.id)).toEqual(['m-fp-zero']);
    } finally {
      vsHandle.close();
      await vsSrv.close();
      vsDb.close();
      fs.rmSync(vsDir, {recursive: true, force: true});
    }
  });

  test('returns 304 Not Modified on /api/battles.json when If-None-Match matches', async () => {
    const first = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby&page=1`);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-cache');
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    const second = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby&page=1`, {
      headers: {'If-None-Match': etag},
    });
    expect(second.status).toBe(304);
  });

  test('returns 304 Not Modified on /api/battles.json for weak gzip If-None-Match', async () => {
    const first = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby&page=1`);
    const etag = first.headers.get('etag')!;
    const weak = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby&page=1`, {
      headers: {'If-None-Match': `W/${etag}`},
    });
    expect(weak.status).toBe(304);
  });

  test('invalidates /api/battles.json ETag after a new match completes', async () => {
    const first = await fetch(`${srv.baseUrl}/api/battles.json?page=1&limit=2`);
    const etag = first.headers.get('etag')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const zero = db.getAgentBySlug('0-error')!;
    const vFp = db.getVersionsForAgent(fp.id)[0];
    const vZero = db.getVersionsForAgent(zero.id)[0];
    db.recordCompletedMatch({
      match: {
        id: 'm-006-fresh',
        ladderId: 'gen1ou20261109',
        p1VersionId: vFp.id,
        p2VersionId: vZero.id,
        seed: '9,9,9,9',
        game1Outcome: 'W',
        game2Outcome: 'W',
        category: 'WW',
        game1Turns: 18,
        game2Turns: 19,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 900,
        p1Game2PeakRam: 900,
        p2Game1PeakRam: 950,
        p2Game2PeakRam: 950,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 140,
        p2Game2BankSeconds: 140,
        p1Game1MeanTurnMillis: 250,
        p1Game2MeanTurnMillis: 250,
        p2Game1MeanTurnMillis: 250,
        p2Game2MeanTurnMillis: 250,
        completedAt: 1_700_000_200,
      },
    });
    const second = await fetch(`${srv.baseUrl}/api/battles.json?page=1&limit=2`, {
      headers: {'If-None-Match': etag},
    });
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).not.toBe(etag);
    const body = await second.json() as {total: number; matches: Array<{id: string}>};
    expect(body.total).toBe(6);
    expect(body.matches[0]?.id).toBe('m-006-fresh');
  });
});

describe('harvested ladder teams API', () => {
  let tmpDir: string;
  let db: Database;
  let ctrl: ReturnType<typeof arena.register>;
  let srv: {baseUrl: string; close: () => Promise<void>};
  let events: string[];
  const rbyPaste = RBY_HARVESTED_TEAMS
    .map((t, i) => `=== [gen1ou] Team ${i + 1} ===\n${t}`)
    .join('\n\n');

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-teams-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML.replace(/status: active/g, 'status: upcoming'),
      1_700_000_000);
    syncQualifiedProjects(db, tmpDir, 1_700_000_000);
    events = [];
    const app = polka();
    ctrl = arena.register(app, {
      db,
      auth: new auth.Auth({db, config: AUTH_CFG}),
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      onUpdate: reason => {
        events.push(reason);
      },
    });
    srv = await startTestServer(app);
  });

  afterEach(async () => {
    ctrl.close();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('requires Bearer authentication on GET /api/arena/ladders/:id/teams', async () => {
    const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
    const pending = await client.getPendingSubmissions();
    expect(pending.ladders.map(l => `${l.id}:${l.status}`)).toContain('gen1ou20261109:upcoming');

    expect((await fetch(`${srv.baseUrl}/api/arena/ladders/gen1ou20261109/teams`)).status).toBe(401);
  });

  test('returns 404 before harvested teams are uploaded', async () => {
    expect((await fetch(`${srv.baseUrl}/api/arena/ladders/gen1ou20261109/teams`, {
      headers: {authorization: `Bearer ${ARENA_SECRET}`},
    })).status).toBe(404);
  });

  test('rejects CLI upload-ladder-teams targeting a non-harvested ladder', async () => {
    const rbyFile = path.join(tmpDir, 'rby.txt');
    fs.writeFileSync(rbyFile, rbyPaste, 'utf8');
    await expect(
      runPkmnCli(['upload-ladder-teams', 'gen9championsvgc2026regmc', rbyFile], {
        db,
        now: 1_700_000_005,
        log: () => undefined,
      })
    ).rejects.toThrow(/harvested/);
  });

  test('rejects CLI upload-ladder-teams containing fewer than 2 distinct teams', async () => {
    const dupFile = path.join(tmpDir, 'dup.txt');
    fs.writeFileSync(
      dupFile,
      [RBY_HARVESTED_TEAMS[0], RBY_HARVESTED_TEAMS[0]]
        .map((t, i) => `=== [gen1ou] Dup ${i + 1} ===\n${t}`)
        .join('\n\n'),
      'utf8'
    );
    await expect(
      runPkmnCli(['upload-ladder-teams', 'gen1ou20261109', dupFile], {
        db,
        now: 1_700_000_006,
        log: () => undefined,
      })
    ).rejects.toThrow(/non-mirror/);
  });

  test('serves uploaded harvested teams with SHA-256 ETag 304 caching', async () => {
    const rbyFile = path.join(tmpDir, 'rby-upload.txt');
    fs.writeFileSync(rbyFile, rbyPaste, 'utf8');
    await runPkmnCli(['upload-ladder-teams', 'gen1ou20261109', rbyFile], {
      db,
      now: 1_700_000_010,
      log: () => undefined,
    });
    expect(db.countLadderTeams('gen1ou20261109')).toBe(4);
    expect(events).toEqual([]);

    const getRes = await fetch(`${srv.baseUrl}/api/arena/ladders/gen1ou20261109/teams`, {
      headers: {authorization: `Bearer ${ARENA_SECRET}`},
    });
    expect(getRes.status).toBe(200);
    const etag = getRes.headers.get('etag')!;
    const body = await getRes.json() as arena.LadderTeamsResponse;
    expect(etag).toBe(`"${body.sha256}"`);
    expect(body.teams).toHaveLength(4);

    const cachedRes = await fetch(`${srv.baseUrl}/api/arena/ladders/gen1ou20261109/teams`, {
      headers: {
        authorization: `Bearer ${ARENA_SECRET}`,
        'if-none-match': etag,
      },
    });
    expect(cachedRes.status).toBe(304);
  });

  test('enforces harvested teams, minimum entries, plus anchor in pkmn set-ladder-status',
    async () => {
      const rbyFile = path.join(tmpDir, 'rby-teams.txt');
      fs.writeFileSync(
        rbyFile,
        RBY_HARVESTED_TEAMS.slice(0, 3)
          .map((t, i) => `=== [gen1ou] Team ${i + 1} ===\n${t}`)
          .join('\n\n'),
        'utf8'
      );
      await runPkmnCli(
        ['upload-ladder-teams', 'gen1ou20261109', rbyFile],
        {db, now: 1_700_000_010, log: () => undefined}
      );
      expect(db.countLadderTeams('gen1ou20261109')).toBe(3);

      await expect(
        runPkmnCli(['set-ladder-status', 'gen1ou20261109', 'active'], {db, now: 1_700_000_020})
      ).rejects.toThrow(/requires at least 2 distinct active entries/);

      const zero = db.getAgentBySlug('0-error')!;
      const fp = db.getAgentBySlug('foul-play')!;
      const vZ = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/zero-rby.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_030,
      });
      const vF = db.createSubmission({
        agentId: fp.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-rby.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_030,
      });
      db.applySubmissionStatus({versionId: vZ.id, smokeStatus: 'passed', now: 1_700_000_040});
      db.applySubmissionStatus({versionId: vF.id, smokeStatus: 'passed', now: 1_700_000_040});

      await expect(
        runPkmnCli(['set-ladder-status', 'gen1ou20261109', 'active'], {db, now: 1_700_000_050})
      ).rejects.toThrow(/no active 1500-Elo anchor/);

      await runPkmnCli(
        ['set-anchor', 'gen1ou20261109', 'foul-play', '1.0.0'],
        {db, now: 1_700_000_060, log: () => undefined}
      );
      await runPkmnCli(
        ['set-ladder-status', 'gen1ou20261109', 'active'],
        {db, now: 1_700_000_070, log: () => undefined}
      );
      expect(db.getLadder('gen1ou20261109')!.status).toBe('active');
    });
});

describe('createServerApp production HTTP hardening', () => {
  let tmpDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-server-app-test-'));
    db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
    syncQualifiedProjects(db, tmpDir, 1_760_000_000);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('converts thrown string-code errors into safe 500 responses without crashing', async () => {
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    handle.app.get('/api/boom', () => {
      throw Object.assign(new Error('SQLITE_SECRET_DETAIL'), {code: 'ERR_SQLITE_ERROR'});
    });
    const srv = await startTestServer(handle.app);
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res = await fetch(`${srv.baseUrl}/api/boom`);
      expect(res.status).toBe(500);
      const body = (await res.json()) as {error: string};
      expect(body.error).toBe('Internal Server Error');
      expect(body.error).not.toContain('SQLITE_SECRET_DETAIL');
    } finally {
      console.error = origError;
      handle.close();
      await srv.close();
    }
  });

  test('blocks unarchived pools ladder log files from static serving', async () => {
    const logDir = path.join(tmpDir, 'arena', 'ladders', 'gen9championsvgc2026regmc');
    fs.mkdirSync(logDir, {recursive: true});
    fs.writeFileSync(
      path.join(logDir, 'vgc-001a.log.json'),
      JSON.stringify({log: ['|player|p1|SecretSet']}) + '\n',
      'utf8'
    );

    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const activeRes = await fetch(
        `${srv.baseUrl}/arena/ladders/gen9championsvgc2026regmc/vgc-001a.log.json`
      );
      expect(activeRes.status).toBe(404);

      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_760_000_500);
      const archivedRes = await fetch(
        `${srv.baseUrl}/arena/ladders/gen9championsvgc2026regmc/vgc-001a.log.json`
      );
      expect(archivedRes.status).toBe(200);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('mounts gated static middleware on an existing Polka app', async () => {
    fs.mkdirSync(path.join(tmpDir, 'arena'), {recursive: true});
    fs.writeFileSync(path.join(tmpDir, 'arena', 'index.html'), '', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'static.txt'), 'ok', 'utf8');

    const logged: string[] = [];
    const preApp = polka();
    preApp.use((req, _res, next) => {
      logged.push(req.url ?? '');
      next();
    });

    const handle = createServerApp({
      app: preApp,
      db,
      publicDir: tmpDir,
      enableDiscord: false,
    });
    const srv = await startTestServer(handle.app);
    try {
      const res = await fetch(`${srv.baseUrl}/arena/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Arena');
      const staticRes = await fetch(`${srv.baseUrl}/static.txt`);
      expect(staticRes.status).toBe(200);
      expect(await staticRes.text()).toBe('ok');
      expect(logged).toEqual(['/arena/', '/static.txt']);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('sets X-Robots-Tag: noindex on .json or /api/ responses', async () => {
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const jsonRes = await fetch(`${srv.baseUrl}/arena.json`);
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get('x-robots-tag')).toBe('noindex');

      const apiJsonRes = await fetch(`${srv.baseUrl}/api/live.json`);
      expect(apiJsonRes.status).toBe(200);
      expect(apiJsonRes.headers.get('x-robots-tag')).toBe('noindex');

      const apiStreamRes = await fetch(`${srv.baseUrl}/api/battles/stream`, {method: 'HEAD'});
      expect(apiStreamRes.status).toBe(200);
      expect(apiStreamRes.headers.get('x-robots-tag')).toBe('noindex');

      const htmlRes = await fetch(`${srv.baseUrl}/arena/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('x-robots-tag')).toBeNull();
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('serves /llms.txt as plain text from publicDir', async () => {
    fs.writeFileSync(path.join(tmpDir, 'llms.txt'), '# pkmn.ai\n', 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const res = await fetch(`${srv.baseUrl}/llms.txt`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/plain\b/);
      expect(await res.text()).toBe('# pkmn.ai\n');
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('redirects static HTML directories without trailing slash', async () => {
    fs.mkdirSync(path.join(tmpDir, 'release'), {recursive: true});
    fs.writeFileSync(path.join(tmpDir, 'release', 'index.html'), '<html></html>', 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const res = await fetch(`${srv.baseUrl}/release?v=1`, {redirect: 'manual'});
      expect(res.status).toBe(301);
      expect(res.headers.get('location')).toBe('/release/?v=1');
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('redirects legacy /rules paths permanently to /arena/rules/', async () => {
    fs.mkdirSync(path.join(tmpDir, 'arena', 'rules'), {recursive: true});
    fs.writeFileSync(
      path.join(tmpDir, 'arena', 'rules', 'index.html'),
      '<html><body>Rules</body></html>',
      'utf8'
    );
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      for (const oldPath of ['/rules', '/rules/', '/rules/index.html']) {
        const res = await fetch(`${srv.baseUrl}${oldPath}?v=1`, {redirect: 'manual'});
        expect(res.status).toBe(301);
        expect(res.headers.get('location')).toBe('/arena/rules/?v=1');
      }
      const res = await fetch(`${srv.baseUrl}/arena/rules/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('Rules');
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('serves pre-built HTML with SSR account avatar and ETag 304', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-static-html-session-secret';
    const sampleHtml =
      '<!doctype html><html><head></head><body>' +
      '<a href="/account/" class="subtle" aria-label="Account" id="account-link" title="Account">' +
      '<svg class="account-icon"></svg></a></body></html>';
    fs.writeFileSync(path.join(tmpDir, 'index.html'), sampleHtml, 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const token = auth.signToken(
        {github: {id: 117249, login: 'scheibo'}, exp: Math.floor(Date.now() / 1000) + 3600},
        process.env.SESSION_SECRET
      );
      const res = await fetch(`${srv.baseUrl}/`, {
        headers: {Cookie: `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`},
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-cache');
      expect(res.headers.get('vary')).toBe('Cookie');
      const etag = res.headers.get('etag');
      expect(etag).toBeTruthy();
      const body = await res.text();
      expect(body).toContain('class="subtle has-avatar"');
      expect(body).toContain('https://avatars.githubusercontent.com/u/117249?s=64');

      const cached = await fetch(`${srv.baseUrl}/`, {
        headers: {
          Cookie: `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`,
          'If-None-Match': etag!,
        },
      });
      expect(cached.status).toBe(304);
    } finally {
      handle.close();
      await srv.close();
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  test('canonicalizes protocol-relative directory redirects in static HTML', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>home</html>', 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'release'), {recursive: true});
    fs.writeFileSync(path.join(tmpDir, 'release', 'index.html'), '<html>release</html>', 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    const port = Number(new URL(srv.baseUrl).port);
    const rawGet = (reqPath: string) => new Promise<{status?: number; location?: string}>(
      (resolve, reject) => {
        const req = http.request({host: '127.0.0.1', port, path: reqPath, method: 'GET'}, res => {
          res.resume();
          res.on('end', () => resolve({status: res.statusCode, location: res.headers.location}));
        });
        req.on('error', reject);
        req.end();
      }
    );
    try {
      expect(await rawGet('//evil.com/..')).toEqual({status: 301, location: '/'});
      expect(await rawGet('//evil.com/../release?v=1')).toEqual({
        status: 301,
        location: '/release/?v=1',
      });
      expect(await rawGet('//release')).toEqual({status: 301, location: '/release/'});
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('blocks percent-encoded skip prefixes in static HTML middleware', async () => {
    fs.mkdirSync(path.join(tmpDir, 'private'), {recursive: true});
    fs.writeFileSync(path.join(tmpDir, 'private', 'index.html'), '<html>secret</html>', 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'release'), {recursive: true});
    fs.writeFileSync(path.join(tmpDir, 'release', 'index.html'), '<html>release</html>', 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    const port = Number(new URL(srv.baseUrl).port);
    const rawStatus = (reqPath: string) => new Promise<number>((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port, path: reqPath, method: 'GET'}, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
    try {
      expect(await rawStatus('/%70rivate/')).toBe(404);
      expect(await rawStatus('/release/../private/')).toBe(404);
      expect(await rawStatus('/PRIVATE/')).toBe(404);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('blocks dot-segment internal error HTML files in static HTML middleware', async () => {
    fs.writeFileSync(path.join(tmpDir, '404.html'), '<html>static 404</html>', 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'release'), {recursive: true});
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    const port = Number(new URL(srv.baseUrl).port);
    const rawStatus = (reqPath: string) => new Promise<number>((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port, path: reqPath, method: 'GET'}, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
    try {
      expect(await rawStatus('/./404.html')).toBe(404);
      expect(await rawStatus('/release/../404.html')).toBe(404);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('sets private no-cache on authenticated dynamic HTML responses', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-dynamic-html-session-secret';
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const token = auth.signToken(
        {github: {id: 117249, login: 'scheibo'}, exp: Math.floor(Date.now() / 1000) + 3600},
        process.env.SESSION_SECRET
      );
      const signedIn = await fetch(`${srv.baseUrl}/arena/`, {
        headers: {Cookie: `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`},
      });
      expect(signedIn.status).toBe(200);
      expect(signedIn.headers.get('cache-control')).toBe('private, no-cache');
      expect(signedIn.headers.get('vary')).toBe('Cookie');

      const signedOut = await fetch(`${srv.baseUrl}/arena/`);
      expect(signedOut.status).toBe(200);
      expect(signedOut.headers.get('cache-control')).toBe('no-cache');
      expect(signedOut.headers.get('vary')).toBe('Cookie');
    } finally {
      handle.close();
      await srv.close();
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  test('does not serve internal error HTML files directly from publicDir', async () => {
    fs.writeFileSync(path.join(tmpDir, '404.html'), '<html>static 404</html>', 'utf8');
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const res = await fetch(`${srv.baseUrl}/404.html`);
      expect(res.status).toBe(404);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('rejects astronomical page query parameters on /api/battles.json', async () => {
    const handle = createServerApp({db, publicDir: tmpDir, enableDiscord: false});
    const srv = await startTestServer(handle.app);
    try {
      const res = await fetch(`${srv.baseUrl}/api/battles.json?page=1e300`);
      expect(res.status).toBe(400);
    } finally {
      handle.close();
      await srv.close();
    }
  });

  test('rejects non-loopback cleartext http:// URLs in arena.Client', () => {
    const prevDev = process.env.ARENA_DEV;
    delete process.env.ARENA_DEV;
    try {
      expect(() => new arena.Client({
        serverUrl: 'http://pkmn.ai',
        arenaSecret: 'secret',
      })).toThrow(/Refusing cleartext HTTP/);
      expect(() => new arena.Client({
        serverUrl: 'https://pkmn.ai',
        arenaSecret: 'secret',
      })).not.toThrow();
    } finally {
      if (prevDev !== undefined) process.env.ARENA_DEV = prevDev;
    }
  });

  test('rejects match-complete submissions targeting upcoming ladders', async () => {
    db.syncLaddersFromYaml(
      `${LADDERS_YAML}\n- name: ADV\n  format: gen3ou\n  version: '0.11.0'\n` +
      '  id: gen3ou20261109\n  team: harvested\n  status: upcoming\n',
      1_760_000_010
    );
    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/z.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_020,
    });
    const v2 = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/f.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_020,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_030});
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1_760_000_030});

    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
    });
    const srv = await startTestServer(app);
    try {
      const res = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/match-complete',
        ARENA_SECRET,
        {
          match: {
            id: 'gen3ou-000001',
            ladderId: 'gen3ou20261109',
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: 'sodium,1',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'win',
            game2EndReason: 'win',
            p1Game1PeakRam: 256,
            p1Game2PeakRam: 256,
            p2Game1PeakRam: 256,
            p2Game2PeakRam: 256,
            p1Game1BankSeconds: 120,
            p1Game2BankSeconds: 120,
            p2Game1BankSeconds: 120,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 100,
            p1Game2MeanTurnMillis: 100,
            p2Game1MeanTurnMillis: 100,
            p2Game2MeanTurnMillis: 100,
            completedAt: 1_760_000_100,
          },
        }
      );
      expect(res.status).toBe(409);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('ignores raw wire seriesLeftHtml on tournament broadcast updates', async () => {
    db.upsertTournament({
      id: '1',
      name: 'Tour 1',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_760_000_000,
      status: 'running',
      gamesPerMatchup: 4,
      parallelTables: 2,
      hardware: 'L4',
    });
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
    });
    const srv = await startTestServer(app);
    try {
      const res = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/tournaments/1/broadcast',
        ARENA_SECRET,
        {
          table: 1,
          mode: 'load',
          seriesLeftHtml: '<img src=x onerror=alert(1)>',
          p1: {name: '0 ERROR', bankSeconds: 150, thinking: true, incrementSeconds: 10},
          p2: {name: 'Foul Play', bankSeconds: 150, thinking: false, incrementSeconds: 10},
          lines: ['|turn|1'],
        }
      );
      expect(res.status).toBe(200);
      const bcast = ctrl.getTournamentBroadcast('1');
      expect(bcast?.seriesLeftHtml).not.toContain('<img');
      expect(bcast?.seriesLeftHtml).toContain('0 ERROR');
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('computes Showdown HP percentages with boundary color rounding across generations', () => {
    const vgcFmt = 'gen9championsvgc2026regmc';
    expect(arena.computePokemonHealth(101, 201, vgcFmt)).toEqual({percent: 50, color: 'green'});
    expect(arena.computePokemonHealth(100, 200, vgcFmt)).toEqual({percent: 50, color: 'yellow'});
    expect(arena.computePokemonHealth(41, 201, vgcFmt)).toEqual({percent: 20, color: 'yellow'});
    expect(arena.computePokemonHealth(40, 200, vgcFmt)).toEqual({percent: 20, color: 'red'});
    expect(arena.computePokemonHealth(200, 201, vgcFmt)).toEqual({percent: 99, color: 'green'});
    expect(arena.computePokemonHealth(1, 201, vgcFmt)).toEqual({percent: 1, color: 'red'});

    expect(arena.computePokemonHealth(200, 201, 'gen9ou')).toEqual({percent: 99, color: 'green'});
    expect(arena.computePokemonHealth(100, 201, 'gen9ou')).toEqual({percent: 50, color: 'yellow'});
    expect(arena.computePokemonHealth(101, 201, 'gen9ou')).toEqual({percent: 51, color: 'green'});
    expect(arena.computePokemonHealth(40, 201, 'gen9ou')).toEqual({percent: 20, color: 'red'});

    expect(arena.computePokemonHealth(101, 201, 'gen1ou')).toEqual({percent: 50, color: 'green'});
    expect(arena.computePokemonHealth(100, 201, 'gen1ou')).toEqual({percent: 50, color: 'yellow'});
    expect(arena.computePokemonHealth(0, 200, 'gen1ou')).toEqual({percent: 0, color: 'fainted'});
  });

  test('shrinks VGC HP indicators from 6 in Team Preview to 4 after selection', () => {
    const previewP1 = [
      {ident: 'p1: Incineroar', condition: '200/200'},
      {ident: 'p1: Flutter Mane', condition: '130/130'},
      {ident: 'p1: Rillaboom', condition: '207/207'},
      {ident: 'p1: Urshifu', condition: '175/175'},
      {ident: 'p1: Raging Bolt', condition: '231/231'},
      {ident: 'p1: Amoonguss', condition: '221/221'},
    ];
    const previewP2 = [
      {ident: 'p2: Calyrex', condition: '175/175'},
      {ident: 'p2: Zamazenta', condition: '199/199'},
      {ident: 'p2: Chien-Pao', condition: '155/155'},
      {ident: 'p2: Ogerpon', condition: '187/187'},
      {ident: 'p2: Tornadus', condition: '186/186'},
      {ident: 'p2: Landorus', condition: '165/165'},
    ];
    const preview = arena.extractBattlePokemonHealth({
      format: 'gen9championsvgc2026regmc',
      lines: [
        `|request|${JSON.stringify({teamPreview: true, side: {id: 'p1', pokemon: previewP1}})}`,
        `|request|${JSON.stringify({teamPreview: true, side: {id: 'p2', pokemon: previewP2}})}`,
      ],
    });
    expect(preview.p1).toHaveLength(6);
    expect(preview.p2).toHaveLength(6);
    expect(preview.p1.every(m => m.percent === 100 && m.color === 'green')).toBe(true);

    const started = arena.extractBattlePokemonHealth({
      format: 'gen9championsvgc2026regmc',
      p1Pokemon: [
        {ident: 'p1: Incineroar', condition: '200/200', active: true},
        {ident: 'p1: Flutter Mane', condition: '39/130', active: true},
        {ident: 'p1: Rillaboom', condition: '207/207', active: false},
        {ident: 'p1: Amoonguss', condition: '221/221', active: false},
      ],
      p2Pokemon: [
        {ident: 'p2: Calyrex', condition: '175/175', active: true},
        {ident: 'p2: Chien-Pao', condition: '0 fnt', active: false},
        {ident: 'p2: Ogerpon', condition: '187/187', active: true},
        {ident: 'p2: Tornadus', condition: '186/186', active: false},
      ],
    });
    expect(started.p1).toEqual([
      {percent: 100, color: 'green'},
      {percent: 30, color: 'yellow'},
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
    ]);
    expect(started.p2).toEqual([
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
      {percent: 0, color: 'fainted'},
    ]);
  });

  test('swaps HP indicator positions when players switch Pokémon', () => {
    const beforeSwitch = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      p1Pokemon: [
        {ident: 'p1: Zoroark', condition: '36/240', active: true},
        {ident: 'p1: Kingambit', condition: '340/340', active: false},
        {ident: 'p1: Great Tusk', condition: '370/370', active: false},
        {ident: 'p1: Dragapult', condition: '317/317', active: false},
        {ident: 'p1: Gholdengo', condition: '315/315', active: false},
        {ident: 'p1: Ting-Lu', condition: '514/514', active: false},
      ],
    });
    expect(beforeSwitch.p1[0]).toEqual({percent: 15, color: 'red'});
    expect(beforeSwitch.p1[1]).toEqual({percent: 100, color: 'green'});

    // `@pkmn/sim` swaps `side.pokemon[0]` with `side.pokemon[1]` when Kingambit switches in
    const afterSwitch = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      p1Pokemon: [
        {ident: 'p1: Kingambit', condition: '340/340', active: true},
        {ident: 'p1: Zoroark', condition: '36/240', active: false},
        {ident: 'p1: Great Tusk', condition: '370/370', active: false},
        {ident: 'p1: Dragapult', condition: '317/317', active: false},
        {ident: 'p1: Gholdengo', condition: '315/315', active: false},
        {ident: 'p1: Ting-Lu', condition: '514/514', active: false},
      ],
    });
    expect(afterSwitch.p1).toEqual([
      {percent: 100, color: 'green'},
      {percent: 15, color: 'red'},
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
      {percent: 100, color: 'green'},
    ]);
  });

  test('moves fainted Pokémon right after replacement while keeping forceSwitch grey', () => {
    // 1. Active M3 faints (`forceSwitch` pending while bench has alive Pokémon): grey stays in 0
    const onForceSwitch = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      p1Pokemon: [
        {ident: 'p1: M3', condition: '0 fnt', active: true},
        {ident: 'p1: M2', condition: '40/100', active: false},
        {ident: 'p1: M1', condition: '80/100', active: false},
        {ident: 'p1: M4', condition: '100/100', active: false},
        {ident: 'p1: M5', condition: '30/100', active: false},
        {ident: 'p1: M6', condition: '15/100', active: false},
      ],
    });
    expect(onForceSwitch.p1.map(m => m.percent)).toEqual([0, 40, 80, 100, 30, 15]);

    // 2. Slot 2 (M2) switches in (`@pkmn/sim` swaps index 0 <-> 1): M2 -> slot 1, M3 -> slot 6
    const afterReplacement = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      p1Pokemon: [
        {ident: 'p1: M2', condition: '40/100', active: true},
        {ident: 'p1: M3', condition: '0 fnt', active: false},
        {ident: 'p1: M1', condition: '80/100', active: false},
        {ident: 'p1: M4', condition: '100/100', active: false},
        {ident: 'p1: M5', condition: '30/100', active: false},
        {ident: 'p1: M6', condition: '15/100', active: false},
      ],
    });
    expect(afterReplacement.p1.map(m => m.percent)).toEqual([40, 80, 100, 30, 15, 0]);

    // 3. Subsequent switch between active M2 and UI slot 4 (M5, at `@pkmn/sim` index 4):
    //    swaps UI slot 1 <-> UI slot 4 in-place while fainted M3 stays pinned at slot 6!
    const afterNextSwitch = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      p1Pokemon: [
        {ident: 'p1: M5', condition: '30/100', active: true},
        {ident: 'p1: M3', condition: '0 fnt', active: false},
        {ident: 'p1: M1', condition: '80/100', active: false},
        {ident: 'p1: M4', condition: '100/100', active: false},
        {ident: 'p1: M2', condition: '40/100', active: false},
        {ident: 'p1: M6', condition: '15/100', active: false},
      ],
    });
    expect(afterNextSwitch.p1.map(m => m.percent)).toEqual([30, 80, 100, 40, 15, 0]);
  });

  test('compacts unreplaceable fainted active slots on empty bench or finished summary', () => {
    // VGC 1v2 endgame: `p1a` fainted, `p1b` alive at 70%, bench empty -> `[70%, 0%, 0%, 0%]`
    const vgcSolo = arena.extractBattlePokemonHealth({
      format: 'gen9championsvgc2026regmc',
      p1Pokemon: [
        {ident: 'p1: Incineroar', condition: '0 fnt', active: true},
        {ident: 'p1: Flutter Mane', condition: '70/100', active: true},
        {ident: 'p1: Rillaboom', condition: '0 fnt', active: false},
        {ident: 'p1: Amoonguss', condition: '0 fnt', active: false},
      ],
    });
    expect(vgcSolo.p1.map(m => m.percent)).toEqual([70, 0, 0, 0]);

    // Finished Game 1 summary after timeout during `forceSwitch`: alive bench slides to front
    const finishedTimeout = arena.extractBattlePokemonHealth({
      format: 'gen9ou',
      finished: true,
      p1Pokemon: [
        {ident: 'p1: M1', condition: '0 fnt', active: true},
        {ident: 'p1: M2', condition: '62/100', active: false},
        {ident: 'p1: M3', condition: '0 fnt', active: false},
        {ident: 'p1: M4', condition: '29/100', active: false},
        {ident: 'p1: M5', condition: '0 fnt', active: false},
        {ident: 'p1: M6', condition: '0 fnt', active: false},
      ],
    });
    expect(finishedTimeout.p1.map(m => m.percent)).toEqual([62, 29, 0, 0, 0, 0]);
  });

  test('exposes sanitized HP indicators on pools heartbeats without leaking logs', async () => {
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({
        serverUrl: srv.baseUrl,
        arenaSecret: ARENA_SECRET,
      });
      await client.sendHeartbeat({
        heartbeatSeq: 10,
        matchId: 'vgc-0000123',
        ladderId: 'gen9championsvgc2026regmc20261109',
        format: 'gen9championsvgc2026regmc',
        game: 2,
        turn: 4,
        activeSlot: 'p2',
        turnStartedAt: 1_760_000_200,
        turnBudgetSeconds: 140,
        incrementSeconds: 25,
        game1Summary: {
          winnerSlot: 'p1',
          turns: 9,
          endReason: 'win',
          p1: {bankSeconds: 144, meanTurnMillis: 260, ram: 810, team: 'P1:aabbccddeeff'},
          p2: {bankSeconds: 132, meanTurnMillis: 295, ram: 920, team: '112233445566'},
          viewer: {
            p1: {
              pokemon: [
                {ident: 'p1: Incineroar', condition: '200/200'},
                {ident: 'p1: Flutter Mane', condition: '98/100'},
                {ident: 'p1: Rillaboom', condition: '207/207'},
                {ident: 'p1: Amoonguss', condition: '221/221'},
              ],
            },
            p2: {
              pokemon: [
                {ident: 'p2: Calyrex', condition: '0 fnt'},
                {ident: 'p2: Chien-Pao', condition: '0 fnt'},
                {ident: 'p2: Ogerpon', condition: '0 fnt'},
                {ident: 'p2: Tornadus', condition: '0 fnt'},
              ],
            },
          },
        },
        // Game 2 swaps seats: Showdown p1 is Foul Play (Match P2), p2 is 0 ERROR (Match P1)
        viewer: {
          p1: {
            pokemon: [
              {ident: 'p1: Incineroar', condition: '40/200'},
              {ident: 'p1: Flutter Mane', condition: '130/130'},
              {ident: 'p1: Rillaboom', condition: '207/207'},
              {ident: 'p1: Amoonguss', condition: '221/221'},
            ],
          },
          p2: {
            pokemon: [
              {ident: 'p2: Calyrex', condition: '196/200'},
              {ident: 'p2: Chien-Pao', condition: '155/155'},
              {ident: 'p2: Ogerpon', condition: '187/187'},
              {ident: 'p2: Tornadus', condition: '186/186'},
            ],
          },
        },
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 138,
          lastTurnMillis: 250,
          meanTurnMillis: 255,
          ram: 820,
          team: '112233445566',
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 136,
          lastTurnMillis: 280,
          meanTurnMillis: 290,
          ram: 940,
          team: 'P1:aabbccddeeff',
        },
      });

      const doc = ctrl.getLiveDocument(1_760_000_202);
      const serialized = JSON.stringify(doc);
      expect(doc.live?.viewer).toBeUndefined();
      expect(serialized).not.toContain('Incineroar');
      expect(serialized).not.toContain('Flutter Mane');
      expect(serialized).not.toContain('Calyrex');
      expect((doc.live?.game1Summary as Record<string, unknown> | undefined)?.viewer)
        .toBeUndefined();

      // Match P1 (0 ERROR) was Showdown p2 in Game 2 (`196/200` -> 98% green)
      expect(doc.live?.p1.pokemon?.[0]).toEqual({percent: 98, color: 'green'});
      expect(doc.live?.p1.pokemon).toHaveLength(4);
      // Match P2 (Foul Play) was Showdown p1 in Game 2 (`40/200` -> 20% red)
      expect(doc.live?.p2.pokemon?.[0]).toEqual({percent: 20, color: 'red'});
      expect(doc.live?.p2.pokemon).toHaveLength(4);
      // Game 1 summary retains Game 1 stats and sanitized final HP orbs
      expect(doc.live?.game1Summary?.p1?.pokemon).toEqual([
        {percent: 100, color: 'green'},
        {percent: 98, color: 'green'},
        {percent: 100, color: 'green'},
        {percent: 100, color: 'green'},
      ]);
      expect(doc.live?.game1Summary?.p2?.pokemon?.[0]).toEqual({percent: 0, color: 'fainted'});
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('sanitizes final pokemon health persisted on match-complete or tournament game-complete',
    async () => {
      db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
      syncQualifiedProjects(db, tmpDir, 1_760_000_000);
      const zero = db.getAgentBySlug('0-error')!;
      const foul = db.getAgentBySlug('foul-play')!;
      const dev = db.getDeveloperByGitHub('pre')!;
      const vgcLadderId = 'gen9championsvgc2026regmc';
      const vgcTeams = Array.from({length: 20}, (_, idx) => `packed-team-${idx + 1}`);
      const v1 = db.createSubmission({
        agentId: zero.id,
        developerId: dev.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error.tar.zst',
        sha256: SHA,
        ladderIds: [vgcLadderId],
        teamsByLadder: {[vgcLadderId]: vgcTeams},
        now: 1_760_000_010,
      });
      const v2 = db.createSubmission({
        agentId: foul.id,
        developerId: dev.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/foul-play.tar.zst',
        sha256: SHA,
        ladderIds: [vgcLadderId],
        teamsByLadder: {[vgcLadderId]: vgcTeams},
        now: 1_760_000_010,
      });
      db.upsertTournament({
        id: '1',
        name: 'Tour 1',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: 1_760_000_000,
        status: 'running',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: zero.id,
        versionId: v1.id,
        seed: 1,
      });
      db.upsertTournamentEntrant({
        tournamentId: '1',
        agentId: foul.id,
        versionId: v2.id,
        seed: 2,
      });
      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
      });
      const srv = await startTestServer(app);
      try {
        const res = await fetch(`${srv.baseUrl}/api/arena/match-complete`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ARENA_SECRET}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            match: {
              id: 'gen9championsvgc2026regmc-0000088',
              ladderId: vgcLadderId,
              p1VersionId: v1.id,
              p2VersionId: v2.id,
              seed: '7,8,9,10',
              game1Outcome: 'W',
              game2Outcome: 'L',
              category: 'WL',
              game1Turns: 11,
              game2Turns: 12,
              game1EndReason: 'win',
              game2EndReason: 'win',
              p1Game1PeakRam: 900,
              p1Game2PeakRam: 920,
              p2Game1PeakRam: 880,
              p2Game2PeakRam: 870,
              p1Game1BankSeconds: 390,
              p1Game2BankSeconds: 380,
              p2Game1BankSeconds: 375,
              p2Game2BankSeconds: 385,
              p1Game1MeanTurnMillis: 240,
              p1Game2MeanTurnMillis: 260,
              p2Game1MeanTurnMillis: 280,
              p2Game2MeanTurnMillis: 250,
              // Raw sim party entries should be sanitized to `{percent, color}` with alive first
              p1Game1Pokemon: [
                {ident: 'p1: Incineroar', condition: '0 fnt', active: true},
                {ident: 'p1: Flutter Mane', condition: '101/201', active: false},
                {ident: 'p1: Rillaboom', condition: '200/200', active: false},
                {ident: 'p1: Urshifu', condition: '0 fnt', active: false},
              ],
              p2Game1Pokemon: [
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
                {percent: 0, color: 'fainted'},
              ],
              completedAt: 1_760_000_250,
            },
          }),
        });
        expect(res.status).toBe(200);

        const battlesRes = await fetch(`${srv.baseUrl}/api/battles.json?slot=vgc`);
        expect(battlesRes.status).toBe(200);
        const battlesJson = await battlesRes.json() as {
          matches: arena.BattleHistoryEntry[];
        };
        const rawBody = JSON.stringify(battlesJson);
        expect(rawBody).not.toContain('Incineroar');
        expect(rawBody).not.toContain('Flutter Mane');
        const saved = battlesJson.matches.find(m => m.id === 'gen9championsvgc2026regmc-0000088');
        expect(saved?.games[0].p1.pokemon).toEqual([
          {percent: 50, color: 'green'},
          {percent: 100, color: 'green'},
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ]);
        expect(saved?.games[0].p2.pokemon).toEqual([
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ]);
        expect(saved?.games[1].p1.pokemon).toBeUndefined();

        const tourRes = await fetch(`${srv.baseUrl}/api/arena/tournaments/1/game-complete`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ARENA_SECRET}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            game: {
              id: 't1-rr-1-2-g001',
              stage: 'Round Robin',
              cycle: 1,
              matchupGame: 1,
              outcome: 'W',
              p1: {versionId: v1.id, team: ''},
              p2: {versionId: v2.id, team: ''},
              games: [{
                gameNumber: 1,
                seed: '1,2,3,4',
                outcome: 'W',
                turns: 28,
                endReason: 'win',
                p1: {
                  bankSeconds: 130,
                  meanTurnMillis: 190,
                  peakRam: 1200,
                  pokemon: [
                    {ident: 'p1: Great Tusk', condition: '0 fnt', active: true},
                    {ident: 'p1: Kingambit', condition: '64/200', active: false},
                  ],
                },
                p2: {
                  bankSeconds: 118,
                  meanTurnMillis: 210,
                  peakRam: 1150,
                  pokemon: [
                    {percent: 0, color: 'fainted'},
                    {percent: 0, color: 'fainted'},
                  ],
                },
              }],
              completedAt: 1_760_000_260,
            },
          }),
        });
        expect(tourRes.status).toBe(200);
        const savedTour = db.getTournamentGame('t1-rr-1-2-g001');
        expect(savedTour?.games[0].p1.pokemon).toEqual([
          {percent: 32, color: 'yellow'},
          {percent: 0, color: 'fainted'},
        ]);
        expect(savedTour?.games[0].p2.pokemon).toEqual([
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ]);
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('jitters non-random live win% to integer precision once per turn', async () => {
    const app = polka();
    const draws = [0.2, 0.1, 0.8, 0.3, 0.4, 0.7, 0.15, 0.25, 0.6, 0.35, 0.5, 0.9];
    let drawIdx = 0;
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      random: () => draws[drawIdx++ % draws.length],
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen1ou-0000501',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 1,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_300,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 145,
          lastTurnMillis: 420,
          meanTurnMillis: 410,
          ram: 812,
          cpuCores: 2.3,
          gpuPercent: 93.2,
          info: {win: 0.634, depth: 8, seldepth: 16, nodes: 50000, nps: 90000},
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 142,
          lastTurnMillis: 17,
          meanTurnMillis: 17,
          ram: 519,
          cpuCores: 0.8,
          gpuPercent: 0,
          info: {win: 0.382, nodes: 12000},
        },
        winHistory: [
          {turn: 0, p1: 0.505, p2: 0.495},
          {turn: 1, p1: 0.634, p2: 0.382},
        ],
      });

      const first = ctrl.getLiveDocument(1_760_000_302).live!;
      expect(first.coarseTelemetry).toBe(true);
      expect(first.viewer).toBeUndefined();
      expect(first.p1.info).toEqual({win: first.winHistory![1].p1});
      expect(first.p2.info).toEqual({win: first.winHistory![1].p2});
      expect(first.p1.info!.depth).toBeUndefined();
      expect(first.p1.info!.nodes).toBeUndefined();
      expect(first.p2.info!.nodes).toBeUndefined();
      const allWins = first.winHistory!
        .flatMap(pt => [pt.p1, pt.p2])
        .filter((w): w is number => w !== undefined);
      expect(allWins).toHaveLength(4);
      for (const w of allWins) {
        expect(Math.round(w * 100)).toBeCloseTo(w * 100, 6);
      }
      expect(Math.abs(first.winHistory![1].p1! - 0.634)).toBeLessThanOrEqual(0.085);
      expect(Math.abs(first.winHistory![1].p2! - 0.382)).toBeLessThanOrEqual(0.085);
      expect(first.p1.ram % 16).toBe(0);
      expect(first.p2.ram % 16).toBe(0);
      expect(first.p1.cpuCores).toBe(2.5);
      expect(first.p2.cpuCores).toBe(1);
      expect(first.p1.gpuPercent! % 5).toBe(0);
      expect(Math.abs(first.p1.gpuPercent! - 93.2)).toBeLessThanOrEqual(8.2);
      expect(first.p2.gpuPercent).toBe(0);
      expect(first.p2.lastTurnMillis).toBeGreaterThanOrEqual(14);
      expect(first.p2.lastTurnMillis).toBeLessThanOrEqual(20);

      // Next turn heartbeat must reuse previously jittered Turn 0/1 values without resampling.
      await client.sendHeartbeat({
        heartbeatSeq: 2,
        matchId: 'gen1ou-0000501',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 2,
        activeSlot: 'p2',
        turnStartedAt: 1_760_000_305,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 144,
          lastTurnMillis: 450,
          meanTurnMillis: 430,
          ram: 816,
          cpuCores: 2.4,
          gpuPercent: 93.2,
          info: {win: 0.71},
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 142,
          lastTurnMillis: 17,
          meanTurnMillis: 17,
          ram: 519,
          cpuCores: 0.8,
          gpuPercent: 0,
          info: {win: 0.382},
        },
        winHistory: [
          {turn: 0, p1: 0.505, p2: 0.495},
          {turn: 1, p1: 0.634, p2: 0.382},
          {turn: 2, p1: 0.71},
        ],
      });

      const second = ctrl.getLiveDocument(1_760_000_306).live!;
      expect(second.winHistory!.slice(0, 2)).toEqual(first.winHistory);
      expect(second.p2.lastTurnMillis).toBe(first.p2.lastTurnMillis);
      expect(second.p1.ram).toBeGreaterThanOrEqual(first.p1.ram);
      expect(second.p1.gpuPercent! % 5).toBe(0);
      expect(second.p2.gpuPercent).toBe(0);

      // Repeat heartbeat on the same turn with unchanged positive gpuPercent must not resample.
      await client.sendHeartbeat({
        heartbeatSeq: 3,
        matchId: 'gen1ou-0000501',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 2,
        activeSlot: 'p2',
        turnStartedAt: 1_760_000_305,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 144,
          lastTurnMillis: 450,
          meanTurnMillis: 430,
          ram: 816,
          cpuCores: 2.4,
          gpuPercent: 93.2,
          info: {win: 0.71},
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 142,
          lastTurnMillis: 17,
          meanTurnMillis: 17,
          ram: 519,
          cpuCores: 0.8,
          gpuPercent: 0,
          info: {win: 0.382},
        },
        winHistory: [
          {turn: 0, p1: 0.505, p2: 0.495},
          {turn: 1, p1: 0.634, p2: 0.382},
          {turn: 2, p1: 0.71},
        ],
      });

      const third = ctrl.getLiveDocument(1_760_000_307).live!;
      expect(third.p1.gpuPercent).toBe(second.p1.gpuPercent);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('jitters private live timings including game1Summary without resampling', () => {
    let drawIdx = 0;
    const draws = [0.25, 0.75, 1e-9, 0.5, 1e-9, 0.5, 1e-9, 0.5, 1e-9, 0.5, 1e-9, 0.5];
    const seededRandom = () => draws[drawIdx++ % draws.length];
    const privacy = arena.createLivePrivacyState('gen9ou-900', 2, seededRandom);

    const rawInput = {
      heartbeatSeq: 1,
      matchId: 'gen9ou-900',
      ladderId: 'gen9ou20261109',
      format: 'gen9ou',
      game: 2 as const,
      turn: 3,
      activeSlot: 'p1' as const,
      turnStartedAt: 1_760_000_400,
      turnBudgetSeconds: 150,
      incrementSeconds: 10,
      leakedTopField: 'secret',
      game1Summary: {
        winnerSlot: 'p1' as const,
        turns: 22,
        leakedG1Field: 'secret',
        p1: {
          bankSeconds: 112,
          initMillis: 1234,
          teamPreviewMillis: 2345,
          meanTurnMillis: 456,
          ram: 777,
          cpuCores: 2.3,
          gpuPercent: 61.4,
          leakedSideField: 'secret',
        },
        p2: {
          bankSeconds: 98,
          initMillis: 567,
          teamPreviewMillis: 890,
          meanTurnMillis: 222,
          ram: 511,
          cpuCores: 0.7,
          gpuPercent: 0,
        },
      },
      p1: {
        slug: '0-error',
        name: '0 ERROR',
        version: '1.0.0',
        bankSeconds: 140,
        initMillis: 1234,
        teamPreviewMillis: 2345,
        lastTurnMillis: 412,
        meanTurnMillis: 398,
        ram: 812,
        cpuCores: 2.3,
        gpuPercent: 72.1,
        leakedSlotField: 'secret',
      },
      p2: {
        slug: 'foul-play',
        name: 'Foul Play',
        version: '1.0.0',
        bankSeconds: 145,
        initMillis: 567,
        teamPreviewMillis: 890,
        lastTurnMillis: 25,
        meanTurnMillis: 25,
        ram: 519,
        cpuCores: 0.8,
        gpuPercent: 33.3,
      },
    } as unknown as arena.LiveMatchInput;

    const first = arena.sanitizeLiveMatch(rawInput, false, {
      privacyState: privacy,
      random: seededRandom,
    });
    expect((first as unknown as Record<string, unknown>).leakedTopField).toBeUndefined();
    expect((first.p1 as unknown as Record<string, unknown>).leakedSlotField).toBeUndefined();
    expect(
      (first.game1Summary as unknown as Record<string, unknown>).leakedG1Field
    ).toBeUndefined();
    expect(
      (first.game1Summary?.p1 as unknown as Record<string, unknown>).leakedSideField
    ).toBeUndefined();
    expect(first.p1.initMillis).not.toBe(1234);
    expect(first.p1.teamPreviewMillis).not.toBe(2345);
    expect(first.game1Summary?.p1?.initMillis).not.toBe(1234);
    expect(first.game1Summary?.p1?.teamPreviewMillis).not.toBe(2345);
    expect(first.game1Summary?.p1?.meanTurnMillis).not.toBe(456);
    expect(first.game1Summary!.p1!.ram % 16).toBe(0);
    expect(first.game1Summary?.p1?.cpuCores).toBe(2.5);
    expect(first.game1Summary!.p1!.gpuPercent! % 5).toBe(0);

    // Turn advances while p2's raw values remain unchanged: p2 and game1Summary must not resample.
    const second = arena.sanitizeLiveMatch(
      {...rawInput, heartbeatSeq: 2, turn: 4, activeSlot: 'p1'},
      false,
      {privacyState: privacy, random: () => 0.999999}
    );
    expect(second.p2.initMillis).toBe(first.p2.initMillis);
    expect(second.p2.teamPreviewMillis).toBe(first.p2.teamPreviewMillis);
    expect(second.p2.lastTurnMillis).toBe(first.p2.lastTurnMillis);
    expect(second.p2.meanTurnMillis).toBe(first.p2.meanTurnMillis);
    expect(second.p2.gpuPercent).toBe(first.p2.gpuPercent);
    expect(second.game1Summary).toEqual(first.game1Summary);
  });

  test('preserves timeout boundaries in jitterLiveTurnMillis', () => {
    // Force extreme positive and negative Box-Muller draws.
    const positiveExtreme = () => 1e-9; // cos(2*pi*1e-9) ~= +1 -> +limit
    let toggle = 0;
    const negativeExtreme = () => (toggle++ % 2 === 0 ? 1e-9 : 0.5); // cos(pi) = -1 -> -limit

    // Fast agent (17 ms) stays realistically fast.
    expect(arena.jitterLiveTurnMillis(17, 150, positiveExtreme)).toBeLessThanOrEqual(20);
    expect(arena.jitterLiveTurnMillis(17, 150, negativeExtreme)).toBeGreaterThanOrEqual(14);

    // Near-timeout non-timed-out turn never crosses into >= budgetMillis.
    expect(arena.jitterLiveTurnMillis(54_950, 55, positiveExtreme)).toBeLessThan(55_000);

    // Actually timed-out turn never drops below budgetMillis.
    expect(arena.jitterLiveTurnMillis(55_000, 55, negativeExtreme)).toBeGreaterThanOrEqual(55_000);
  });

  test('quantizes peak RAM monotonically in 16 MiB steps', () => {
    const offset = 7.3;
    let prev = 0;
    for (const raw of [120, 128, 130, 512, 1024, 14_335]) {
      const q = arena.quantizeLivePeakRam(raw, offset);
      expect(q % 16).toBe(0);
      expect(q).toBeGreaterThanOrEqual(prev);
      expect(Math.abs(q - raw)).toBeLessThanOrEqual(16);
      expect(q).toBeLessThan(14_336);
      prev = q;
    }
    expect(arena.quantizeLivePeakRam(14_336, 0)).toBeGreaterThanOrEqual(14_336);
  });

  test('clamps and quantizes jitterLiveGpuPercent in 5% steps', () => {
    const positiveExtreme = () => 1e-9; // cos(2*pi*1e-9) ~= +1 -> +limit
    let toggle = 0;
    const negativeExtreme = () => (toggle++ % 2 === 0 ? 1e-9 : 0.5); // cos(pi) = -1 -> -limit

    expect(arena.jitterLiveGpuPercent(undefined, positiveExtreme)).toBeUndefined();
    expect(arena.jitterLiveGpuPercent(0, positiveExtreme)).toBe(0);
    expect(arena.jitterLiveGpuPercent(-1, negativeExtreme)).toBe(0);

    // Positive GPU usage clamps to [5, 100] in 5% steps so it never drops to 0% or exceeds 100%.
    expect(arena.jitterLiveGpuPercent(1, negativeExtreme)).toBe(5);
    expect(arena.jitterLiveGpuPercent(99, positiveExtreme)).toBe(100);
    expect(arena.jitterLiveGpuPercent(100, positiveExtreme)).toBe(100);

    for (const raw of [12.3, 50, 93.2]) {
      const hi = arena.jitterLiveGpuPercent(raw, positiveExtreme)!;
      const lo = arena.jitterLiveGpuPercent(raw, negativeExtreme)!;
      expect(hi % 5).toBe(0);
      expect(lo % 5).toBe(0);
      expect(hi).toBeGreaterThanOrEqual(5);
      expect(hi).toBeLessThanOrEqual(100);
      expect(Math.abs(hi - raw)).toBeLessThanOrEqual(7.5);
      expect(Math.abs(lo - raw)).toBeLessThanOrEqual(7.5);
    }
  });

  test('keeps random ladder live telemetry exact without coarseTelemetry', async () => {
    db.syncLaddersFromYaml(
      `${LADDERS_YAML}\n- name: RAND\n  format: gen9randombattle\n  version: '0.11.0'\n` +
      '  id: gen9randombattle20261109\n  team: random\n  status: active\n',
      1_760_000_000
    );
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      liveBroadcastDelayMaxMillis: 100,
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen9randombattle-0000502',
        ladderId: 'gen9randombattle20261109',
        format: 'gen9randombattle',
        game: 1,
        turn: 2,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_400,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        viewer: {lines: ['|player|p1|0 ERROR|1', '|turn|2']},
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 148,
          lastTurnMillis: 173,
          meanTurnMillis: 169,
          ram: 813,
          cpuCores: 2.3,
          gpuPercent: 87.4,
          info: {win: 0.634, depth: 6, nodes: 142000, nps: 95000},
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 147,
          lastTurnMillis: 211,
          meanTurnMillis: 205,
          ram: 719,
          cpuCores: 1.7,
          info: {win: 0.412, nodes: 31500},
        },
        winHistory: [{turn: 2, p1: 0.634, p2: 0.412}],
      });

      const live = ctrl.getLiveDocument(1_760_000_401).live!;
      expect(live.coarseTelemetry).toBeUndefined();
      expect(live.p1.lastTurnMillis).toBe(173);
      expect(live.p1.meanTurnMillis).toBe(169);
      expect(live.p1.ram).toBe(813);
      expect(live.p1.cpuCores).toBe(2.3);
      expect(live.p1.gpuPercent).toBe(87.4);
      expect(live.p1.info).toEqual({win: 0.634, depth: 6, nodes: 142000, nps: 95000});
      expect(live.winHistory).toEqual([{turn: 2, p1: 0.634, p2: 0.412}]);
      expect(live.viewer?.lines).toEqual(['|player|p1|0 ERROR|1', '|turn|2']);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  const waitForCondition = async (
    predicate: () => boolean,
    timeoutMillis = 2000
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMillis;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error(`Condition not met within ${timeoutMillis}ms`);
      }
      await new Promise(r => setTimeout(r, 10));
    }
  };

  test('delays non-random live publication when liveBroadcastDelayMaxMillis is configured',
    async () => {
      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        liveBroadcastDelayMaxMillis: 120,
        random: () => 0.9,
      });
      const srv = await startTestServer(app);
      try {
        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        await client.sendHeartbeat({
          heartbeatSeq: 1,
          matchId: 'gen1ou-0000503',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: 1,
          activeSlot: 'p1',
          turnStartedAt: 1_760_000_500,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 148,
            lastTurnMillis: 150,
            meanTurnMillis: 150,
            ram: 600,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 148,
            lastTurnMillis: 150,
            meanTurnMillis: 150,
            ram: 600,
          },
        });
        // Not yet publicly visible before the random delay elapses.
        expect(ctrl.getLiveDocument(1_760_000_500).live).toBeUndefined();

        await waitForCondition(
          () => ctrl.getLiveDocument(1_760_000_501).live?.matchId === 'gen1ou-0000503'
        );
        expect(ctrl.getLiveDocument(1_760_000_501).live?.matchId).toBe('gen1ou-0000503');

        // A pending delayed frame is cancelled immediately when idle arrives.
        await client.sendHeartbeat({
          heartbeatSeq: 2,
          matchId: 'gen1ou-0000503',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: 2,
          activeSlot: 'p2',
          turnStartedAt: 1_760_000_502,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 147,
            lastTurnMillis: 150,
            meanTurnMillis: 150,
            ram: 600,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 148,
            lastTurnMillis: 150,
            meanTurnMillis: 150,
            ram: 600,
          },
        });
        await client.sendHeartbeat({idle: true});
        await new Promise(r => setTimeout(r, 200));
        expect(ctrl.getLiveDocument(1_760_000_503).live).toBeUndefined();
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('coalesces rapid non-random heartbeats without starving delayed publication', async () => {
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      liveBroadcastDelayMaxMillis: 80,
      random: () => 0.9,
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      // Send rapid heartbeats spaced 20 ms apart until at least one frame publishes mid-stream
      // (proving subsequent heartbeats do not reset the timer and starve publication).
      let publishedMidStream = false;
      let lastSeq = 0;
      for (let seq = 1; seq <= 25; seq++) {
        lastSeq = seq;
        await client.sendHeartbeat({
          heartbeatSeq: seq,
          matchId: 'gen1ou-0000504',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: seq,
          activeSlot: seq % 2 === 1 ? 'p1' : 'p2',
          turnStartedAt: 1_760_000_600 + seq,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 150 - seq,
            lastTurnMillis: 25,
            meanTurnMillis: 25,
            ram: 600,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 150 - seq,
            lastTurnMillis: 25,
            meanTurnMillis: 25,
            ram: 600,
          },
        });
        if (ctrl.getLiveDocument(1_760_000_610).live?.matchId === 'gen1ou-0000504') {
          publishedMidStream = true;
          if (seq >= 6) break;
        }
        await new Promise(r => setTimeout(r, 20));
      }
      expect(publishedMidStream).toBe(true);
      await waitForCondition(
        () => ctrl.getLiveDocument(1_760_000_611).live?.turn === lastSeq
      );
      expect(ctrl.getLiveDocument(1_760_000_611).live?.turn).toBe(lastSeq);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('marks idle heartbeat as transition when initial frame is still delayed', async () => {
    const app = polka();
    const transitions: Array<{live?: string; transition?: boolean}> = [];
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      liveBroadcastDelayMaxMillis: 200,
      random: () => 0.9,
      onHeartbeat: info => {
        transitions.push({live: info.live?.matchId, transition: info.transition});
      },
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen1ou-0000505',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        turn: 1,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_700,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 50,
          meanTurnMillis: 50,
          ram: 600,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 150,
          lastTurnMillis: 50,
          meanTurnMillis: 50,
          ram: 600,
        },
      });
      await client.sendHeartbeat({idle: true});
      expect(transitions).toEqual([
        {live: 'gen1ou-0000505', transition: true},
        {live: undefined, transition: true},
      ]);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('reuses live-jittered winHistory from both games on match-complete', async () => {
    const app = polka();
    let seed = 42;
    const seededRandom = () => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      liveBroadcastDelayMaxMillis: 0,
      random: seededRandom,
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      const rby = db.getLadders().find(l => l.slot === 'rby')!;
      const a1 = db.getAgentBySlug('0-error')!;
      const a2 = db.getAgentBySlug('foul-play')!;
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '9.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-9.tar.zst',
        sha256: '1'.repeat(64),
        ladderIds: [rby.id],
        now: 1_760_000_800,
      });
      const v2 = db.createSubmission({
        agentId: a2.id,
        version: '9.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-9.tar.zst',
        sha256: '2'.repeat(64),
        ladderIds: [rby.id],
        now: 1_760_000_800,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_801});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1_760_000_801});

      const rawG1History: arena.WinHistoryPoint[] = [
        {turn: 1, p1: 0.512, p2: 0.488},
        {turn: 2, p1: 0.674, p2: 0.341},
      ];
      const rawG2History: arena.WinHistoryPoint[] = [
        {turn: 1, p1: 0.443, p2: 0.562},
        {turn: 2, p1: 0.289, p2: 0.724},
      ];
      const baseSlot = (slug: string, name: string) => ({
        slug,
        name,
        version: '9.0.0',
        bankSeconds: 140,
        lastTurnMillis: 120,
        meanTurnMillis: 120,
        ram: 600,
      });

      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'gen1ou-0000801',
        ladderId: rby.id,
        format: 'gen1ou',
        game: 1,
        turn: 2,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_810,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {...baseSlot('0-error', '0 ERROR'), info: {win: 0.674}},
        p2: {...baseSlot('foul-play', 'Foul Play'), info: {win: 0.341}},
        winHistory: rawG1History,
      });
      const liveG1 = ctrl.getLiveDocument(1_760_000_811).live!.winHistory!;
      expect(liveG1).toHaveLength(2);
      expect(liveG1).not.toEqual(rawG1History);

      await client.sendHeartbeat({
        heartbeatSeq: 2,
        matchId: 'gen1ou-0000801',
        ladderId: rby.id,
        format: 'gen1ou',
        game: 2,
        turn: 2,
        activeSlot: 'p2',
        turnStartedAt: 1_760_000_820,
        turnBudgetSeconds: 150,
        incrementSeconds: 10,
        p1: {...baseSlot('0-error', '0 ERROR'), info: {win: 0.289}},
        p2: {...baseSlot('foul-play', 'Foul Play'), info: {win: 0.724}},
        winHistory: rawG2History,
      });
      const liveG2 = ctrl.getLiveDocument(1_760_000_821).live!.winHistory!;
      expect(liveG2).toHaveLength(2);
      expect(liveG2).not.toEqual(rawG2History);

      // Include an extra final turn on Game 2 that wasn't seen in live heartbeats to verify it
      // still gets jittered once while turns 1-2 match live bit-for-bit.
      await client.completeMatch({
        match: {
          id: 'gen1ou-0000801',
          ladderId: rby.id,
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 2,
          game2Turns: 3,
          game1EndReason: 'win',
          game2EndReason: 'win',
          p1Game1PeakRam: 600,
          p1Game2PeakRam: 600,
          p2Game1PeakRam: 600,
          p2Game2PeakRam: 600,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 135,
          p2Game1BankSeconds: 138,
          p2Game2BankSeconds: 132,
          p1Game1MeanTurnMillis: 120,
          p1Game2MeanTurnMillis: 120,
          p2Game1MeanTurnMillis: 120,
          p2Game2MeanTurnMillis: 120,
          game1WinHistory: rawG1History,
          game2WinHistory: [...rawG2History, {turn: 3, p1: 0.114, p2: 0.892}],
          completedAt: 1_760_000_830,
        },
      });

      const saved = db.getMatch('gen1ou-0000801')!;
      expect(saved.games[0].winHistory).toEqual(liveG1);
      expect(saved.games[1].winHistory?.slice(0, 2)).toEqual(liveG2);
      expect(saved.games[1].winHistory?.[2]?.turn).toBe(3);
      const t3p1 = saved.games[1].winHistory![2].p1!;
      expect(Math.round(t3p1 * 100)).toBeCloseTo(t3p1 * 100, 6);
      expect(Math.abs(t3p1 - 0.114)).toBeLessThanOrEqual(0.085);

      // Repeated /api/battles.json reads must return identical persisted values (no re-jitter).
      const res1 = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby`);
      const json1 = (await res1.json()) as {matches: arena.BattleHistoryEntry[]};
      const res2 = await fetch(`${srv.baseUrl}/api/battles.json?slot=rby`);
      const json2 = (await res2.json()) as {matches: arena.BattleHistoryEntry[]};
      const m1 = json1.matches.find(m => m.id === 'gen1ou-0000801')!;
      const m2 = json2.matches.find(m => m.id === 'gen1ou-0000801')!;
      expect(m1.games[0].winHistory).toEqual(liveG1);
      expect(m2.games[0].winHistory).toEqual(liveG1);
      expect(m1.games[1].winHistory).toEqual(m2.games[1].winHistory);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('persists exact unjittered winHistory for random ladder match-complete', async () => {
    db.syncLaddersFromYaml(
      `${LADDERS_YAML}\n- name: RAND\n  format: gen9randombattle\n  version: '0.11.0'\n` +
      '  id: gen9randombattle20261109\n  team: random\n  status: active\n',
      1_760_000_000
    );
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      liveBroadcastDelayMaxMillis: 0,
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      const rand = db.getLadders().find(l => l.slot === 'rand')!;
      const a1 = db.getAgentBySlug('0-error')!;
      const a2 = db.getAgentBySlug('foul-play')!;
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '9.0.1',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-91.tar.zst',
        sha256: '3'.repeat(64),
        ladderIds: [rand.id],
        now: 1_760_000_800,
      });
      const v2 = db.createSubmission({
        agentId: a2.id,
        version: '9.0.1',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-91.tar.zst',
        sha256: '4'.repeat(64),
        ladderIds: [rand.id],
        now: 1_760_000_800,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_801});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1_760_000_801});

      const rawG1History: arena.WinHistoryPoint[] = [
        {turn: 1, p1: 0.512, p2: 0.488},
        {turn: 2, p1: 0.674, p2: 0.341},
      ];
      const rawG2History: arena.WinHistoryPoint[] = [
        {turn: 1, p1: 0.443, p2: 0.562},
        {turn: 2, p1: 0.289, p2: 0.724},
      ];
      await client.completeMatch({
        match: {
          id: 'gen9randombattle-0000802',
          ladderId: rand.id,
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed: '5,6,7,8',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 2,
          game2Turns: 2,
          game1EndReason: 'win',
          game2EndReason: 'win',
          p1Game1PeakRam: 600,
          p1Game2PeakRam: 600,
          p2Game1PeakRam: 600,
          p2Game2PeakRam: 600,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 135,
          p2Game1BankSeconds: 138,
          p2Game2BankSeconds: 132,
          p1Game1MeanTurnMillis: 120,
          p1Game2MeanTurnMillis: 120,
          p2Game1MeanTurnMillis: 120,
          p2Game2MeanTurnMillis: 120,
          game1WinHistory: rawG1History,
          game2WinHistory: rawG2History,
          completedAt: 1_760_000_840,
        },
      });
      const randSaved = db.getMatch('gen9randombattle-0000802')!;
      expect(randSaved.games[0].winHistory).toEqual(rawG1History);
      expect(randSaved.games[1].winHistory).toEqual(rawG2History);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('nginx upstream keepalive_timeout stays below Node keepAliveTimeout', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const upstreamIdx = conf.indexOf('upstream pkmn_node {');
    expect(upstreamIdx).toBeGreaterThanOrEqual(0);
    const upstreamBlock = conf.slice(upstreamIdx, conf.indexOf('}', upstreamIdx) + 1);
    const match = /\bkeepalive_timeout\s+(\d+)s;/.exec(upstreamBlock);
    expect(match).not.toBeNull();
    const nginxTimeoutMillis = Number(match![1]) * 1000;
    expect(nginxTimeoutMillis).toBeGreaterThan(0);
    expect(nginxTimeoutMillis).toBeLessThan(KEEP_ALIVE_TIMEOUT_MILLIS);
    expect(HEADERS_TIMEOUT_MILLIS).toBeGreaterThan(KEEP_ALIVE_TIMEOUT_MILLIS);
  });

  test('nginx nests 512m ladder archive location inside ^~ /api/arena/', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const apiArenaIdx = conf.indexOf('location ^~ /api/arena/ {');
    const archiveIdx = conf.indexOf('location ~ ^/api/arena/ladders/[^/]+/archive$ {');
    expect(apiArenaIdx).toBeGreaterThan(0);
    expect(archiveIdx).toBeGreaterThan(apiArenaIdx);
    const between = conf.slice(apiArenaIdx, archiveIdx);
    const openBraces = (between.match(/\{/g) ?? []).length;
    const closeBraces = (between.match(/\}/g) ?? []).length;
    expect(openBraces - closeBraces).toBe(1);
    const archiveBlock = conf.slice(archiveIdx, conf.indexOf('}', archiveIdx) + 1);
    expect(archiveBlock).toContain('client_max_body_size 512m;');
    expect(archiveBlock).toContain('proxy_request_buffering off;');
  });

  test('nginx nests SSE tournament stream inside buffered ^~ /api/tournaments/', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const apiToursIdx = conf.indexOf('location ^~ /api/tournaments/ {');
    const streamMatch = /location ~ (\^\/api\/tournaments\/[^ ]+) \{/.exec(
      conf.slice(apiToursIdx)
    );
    expect(apiToursIdx).toBeGreaterThan(0);
    expect(streamMatch).not.toBeNull();
    const streamRe = new RegExp(streamMatch![1]);
    expect(streamRe.test('/api/tournaments/1/stream')).toBe(true);
    expect(streamRe.test('/api/tournaments/1/stream/')).toBe(true);
    expect(streamRe.test('/api/tournaments/1/games.json')).toBe(false);
    const streamIdx = apiToursIdx + streamMatch!.index;
    const parentPrefix = conf.slice(apiToursIdx, streamIdx);
    expect(parentPrefix).not.toContain('gzip off;');
    expect(parentPrefix).not.toContain('proxy_buffering off;');
    expect(parentPrefix).not.toContain('limit_conn sse_conn');
    const openBraces = (parentPrefix.match(/\{/g) ?? []).length;
    const closeBraces = (parentPrefix.match(/\}/g) ?? []).length;
    expect(openBraces - closeBraces).toBe(1);
    const streamBlock = conf.slice(streamIdx, conf.indexOf('}', streamIdx) + 1);
    expect(streamBlock).toContain('gzip off;');
    expect(streamBlock).toContain('proxy_buffering off;');
    expect(streamBlock).toContain('limit_conn sse_conn 8;');
  });

  test('nginx repeats HSTS in every location block declaring add_header', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const locRe = /\blocation\b[^{]*\{/g;
    let match: RegExpExecArray | null;
    let checked = 0;
    const missingHsts: string[] = [];
    while ((match = locRe.exec(conf)) !== null) {
      let depth = 1;
      let i = match.index + match[0].length;
      while (i < conf.length && depth > 0) {
        if (conf[i] === '{') depth++;
        else if (conf[i] === '}') depth--;
        i++;
      }
      const block = conf.slice(match.index, i);
      if (/\badd_header\b/.test(block)) {
        checked++;
        if (!block.includes('add_header Strict-Transport-Security "max-age=63072000" always;')) {
          missingHsts.push(match[0].trim());
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5);
    expect(missingHsts).toEqual([]);
  });

  test('nginx disables 30d caching on daily-overwritten ladder .tar.zst archives', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const ladderIdx = conf.indexOf(
      'location ~* ^/arena/ladders/[^/]+/[^/]+\\.tar\\.zst$ {'
    );
    const tourneyIdx = conf.indexOf(
      'location ~* ^/arena/tournaments/[^/]+/[^/]+\\.tar\\.zst$ {'
    );
    expect(ladderIdx).toBeGreaterThan(0);
    expect(tourneyIdx).toBeGreaterThan(0);
    const ladderBlock = conf.slice(ladderIdx, conf.indexOf('}', ladderIdx) + 1);
    const tourneyBlock = conf.slice(tourneyIdx, conf.indexOf('}', tourneyIdx) + 1);
    expect(ladderBlock).toContain('expires -1;');
    expect(ladderBlock).not.toContain('add_header');
    expect(tourneyBlock).toContain('expires 30d;');
    expect(tourneyBlock).not.toContain('add_header');
  });

  test('nginx hardens /arena/viewer/ CSP directives', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const viewerIdx = conf.indexOf('location ^~ /arena/viewer/ {');
    expect(viewerIdx).toBeGreaterThan(0);
    const viewerBlock = conf.slice(viewerIdx, conf.indexOf('}', viewerIdx) + 1);
    expect(viewerBlock).toContain('sandbox allow-scripts;');
    expect(viewerBlock).toContain("frame-ancestors 'self';");
    expect(viewerBlock).toContain("base-uri 'none';");
    expect(viewerBlock).toContain("form-action 'none';");
  });

  test('nginx serves content-hashed base stylesheet as immutable before generic css/js', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const hashedIdx = conf.indexOf('location ~ ^/index\\.[0-9a-f]+\\.css$ {');
    const genericIdx = conf.indexOf('location ~* \\.(css|js)$ {');
    expect(hashedIdx).toBeGreaterThan(0);
    expect(genericIdx).toBeGreaterThan(hashedIdx);
    const hashedBlock = conf.slice(hashedIdx, conf.indexOf('}', hashedIdx) + 1);
    expect(hashedBlock).toContain('Cache-Control "public, max-age=31536000, immutable"');
    const manifestIdx = conf.indexOf('location = /assets/manifest.json {');
    expect(manifestIdx).toBeGreaterThan(0);
    const manifestBlock = conf.slice(manifestIdx, conf.indexOf('}', manifestIdx) + 1);
    expect(manifestBlock).toContain('return 404;');
  });

  test('nginx serves project logos statically inside ^~ /projects/ with immutable cache', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    expect(conf).toContain('map $arg_v $logo_cache_control {');
    expect(conf).toContain('"~^[0-9a-f]{8}$" "public, max-age=31536000, immutable";');
    const projectsIdx = conf.indexOf('location ^~ /projects/ {');
    const rasterIdx = conf.indexOf('location ~ ^/projects/[^/]+\\.(?:png|webp|gif|jpe?g)$ {');
    const svgIdx = conf.indexOf('location ~ ^/projects/[^/]+\\.svg$ {');
    expect(projectsIdx).toBeGreaterThan(0);
    expect(rasterIdx).toBeGreaterThan(projectsIdx);
    expect(svgIdx).toBeGreaterThan(rasterIdx);
    const rasterBlock = conf.slice(rasterIdx, conf.indexOf('}', rasterIdx) + 1);
    const svgBlock = conf.slice(svgIdx, conf.indexOf('}', svgIdx) + 1);
    expect(rasterBlock).toContain('add_header Cache-Control $logo_cache_control always;');
    expect(rasterBlock).toContain('try_files $uri =404;');
    expect(svgBlock).toContain('add_header Cache-Control $logo_cache_control always;');
    expect(svgBlock).toContain(
      'add_header Content-Security-Policy ' +
      '"default-src \'none\'; style-src \'unsafe-inline\'; sandbox" always;'
    );
    expect(svgBlock).toContain('try_files $uri =404;');
  });

  test('retains locked seasonal rosters on settling pools ladders', async () => {
    const vgcId = 'gen9championsvgc2026regmc';
    const slugs = ['0-error', 'foul-play', 'pokechamp', 'metamon'];
    syncQualifiedProjects(
      db,
      undefined,
      1_760_000_000,
      `- name: PokeChamp
  active: 2026
  arena:
    owners:
      champ: champ.1003
`
    );

    const versionIds: number[] = [];
    for (let i = 0; i < slugs.length; i++) {
      const agent = db.getAgentBySlug(slugs[i])!;
      const packed = Array.from({length: 20}, (_, j) => `Team${i}_${j}||leftovers||tackle|||||||`);
      const v = db.createSubmission({
        agentId: agent.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slugs[i]}.tar.zst`,
        sha256: String(i + 1).repeat(64),
        ladderIds: [vgcId],
        teamsByLadder: {[vgcId]: packed},
        now: 1_760_000_010 + i,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_760_000_020 + i});
      versionIds.push(v.id);
    }

    db.setLadderAnchor(vgcId, '0-error', '1.0.0', 1_760_000_030);
    db.rotateLadder({
      oldLadderId: vgcId,
      archivedName: 'VGC Reg M-C',
      next: {id: 'gen9championsvgc2026regmd', format: 'gen9championsvgc2026regmd'},
      now: 1_760_000_050,
    });
    expect(db.getLadder(vgcId)?.status).toBe('settling');

    // Quarantine 2 of the 4 agents, leaving 2 active agents with 4 locked seasonal rosters.
    db.quarantineVersion('pokechamp', '1.0.0', 'crash', 1_760_000_060);
    db.quarantineVersion('metamon', '1.0.0', 'crash', 1_760_000_061);
    expect(db.getLadder(vgcId)?.status).toBe('settling');

    const app = polka();
    const ctrl = arena.register(app, {db, arenaSecret: ARENA_SECRET, publicDir: tmpDir});
    const srv = await startTestServer(app);
    try {
      const res = await apiJson(srv.baseUrl, 'GET', '/api/arena/ladders', ARENA_SECRET);
      expect(res.status).toBe(200);
      const body = res.data as {
        ladders: Array<{
          id: string;
          status: string;
          min: number;
          entries: arena.LadderMatchStateInput['entries'];
          pairAggregates: arena.LadderMatchStateInput['pairs'];
          roster?: Array<{agentId: number; agentName: string; teams: string[]}>;
        }>;
      };
      const vgc = body.ladders.find(l => l.id === vgcId)!;
      expect(vgc).toBeDefined();
      expect(vgc.status).toBe('settling');
      expect(vgc.roster).toHaveLength(4);

      const state = arena.buildLadderMatchState({
        ladder: {id: vgc.id, status: 'settling', min: vgc.min},
        entries: vgc.entries,
        pairs: vgc.pairAggregates,
        rosterAgentIds: new Set(vgc.roster!.map(r => r.agentId)),
      });
      expect(state).toBeDefined();
      expect(state!.activeAgentIndices).toHaveLength(2);
      expect(versionIds).toHaveLength(4);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('exposes quarantinedVersionIds on GET /api/arena/ladders', async () => {
    const a1 = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: a1.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/z.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_010,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_020});
    db.quarantineVersion('0-error', '1.0.0', 'crash loop', 1_760_000_030);

    const app = polka();
    const ctrl = arena.register(app, {db, arenaSecret: ARENA_SECRET, publicDir: tmpDir});
    const srv = await startTestServer(app);
    try {
      const before = await apiJson(srv.baseUrl, 'GET', '/api/arena/ladders', ARENA_SECRET);
      expect(before.status).toBe(200);
      expect(before.data.quarantinedVersionIds).toContain(v1.id);
      expect(before.data.smokeCadence).toEqual({maxPerCycle: 1, everyCycles: 1});

      db.setSmokeCadence({maxPerCycle: 2, everyCycles: 4}, 1_760_000_035);
      db.unquarantineVersion('0-error', '1.0.0', 1_760_000_040);
      const after = await apiJson(srv.baseUrl, 'GET', '/api/arena/ladders', ARENA_SECRET);
      expect(after.status).toBe(200);
      expect(after.data.quarantinedVersionIds).not.toContain(v1.id);
      expect(after.data.activatedVersionIds).toContain(v1.id);
      expect(after.data.smokeCadence).toEqual({maxPerCycle: 2, everyCycles: 4});
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('exposes stagedVersionIds while scrubbing ladder authToken on staged',
    async () => {
      const a1 = db.getAgentBySlug('0-error')!;
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '2.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/z-2.0.0.tar.zst',
        sha256: SHA,
        authTokenEncoding: encryptSecret('ghp_ladder_secret', AUTH_CFG.sessionSecret),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_010,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: 1_760_000_020});
      // Ladder auth token is scrubbed immediately once diagnostic fetch completes.
      expect(db.getVersionById(v1.id)?.authTokenEncoding).toBeUndefined();

      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        auth: new auth.Auth({db, config: AUTH_CFG}),
      });
      const srv = await startTestServer(app);
      try {
        // Staged versions appear in stagedVersionIds (not activatedVersionIds) and return 409.
        const beforeSnap = await apiJson(srv.baseUrl, 'GET', '/api/arena/ladders', ARENA_SECRET);
        expect(beforeSnap.data.stagedVersionIds).toContain(v1.id);
        expect(beforeSnap.data.activatedVersionIds).not.toContain(v1.id);
        const stagedRes = await apiJson(
          srv.baseUrl, 'GET', `/api/arena/artifacts/${v1.id}`, ARENA_SECRET
        );
        expect(stagedRes.status).toBe(409);

        // Once activated, artifact metadata moves to activatedVersionIds without any authToken.
        db.activateStagedVersion({versionId: v1.id, agentId: a1.id, now: 1_760_000_030});
        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        const snap = await client.getPlayableLadders();
        expect(snap.activatedVersionIds).toContain(v1.id);
        expect(snap.stagedVersionIds).not.toContain(v1.id);

        const artifact = await client.getActivatedArtifact(v1.id);
        expect(artifact).toMatchObject({
          versionId: v1.id,
          agentSlug: '0-error',
          version: '2.0.0',
          package: 'bundle',
          sha256: SHA,
        });
        expect(artifact.authToken).toBeUndefined();
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('exposes L1/L2/L3 pools balance state on GET /api/arena/ladders', async () => {
    const vgcId = 'gen9championsvgc2026regmc';
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(vgcId);
    const now = 1_760_000_000;
    const versions: Array<{agentId: number; versionId: number}> = [];
    for (let i = 1; i <= 4; i++) {
      db.db.prepare(
        `INSERT INTO agents (id, slug, name, status, updated_at)
         VALUES (?, ?, ?, 'qualified', ?)`
      ).run(100 + i, `vgc-a${i}`, `VgcAgent${i}`, now);
      db.db.prepare(
        `INSERT INTO agent_versions (
           id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
         ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', ?, ?)`
      ).run(200 + i, 100 + i, `https://example.com/a${i}`, SHA, now, now);
      db.db.prepare(
        `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
         VALUES (?, ?, 'champion', ?)`
      ).run(vgcId, 200 + i, now);
      db.replaceSavedTeams(vgcId, 100 + i, [`vgc-team-${i}-1`, `vgc-team-${i}-2`], now);
      db.db.prepare(
        `UPDATE agent_ladder_teams SET status = 'active'
         WHERE ladder_id = ? AND agent_id = ?`
      ).run(vgcId, 100 + i);
      versions.push({agentId: 100 + i, versionId: 200 + i});
    }

    db.recordCompletedMatch({
      match: {
        id: 'vgc-api-1',
        ladderId: vgcId,
        p1VersionId: versions[0].versionId,
        p2VersionId: versions[1].versionId,
        seed: '1,2,3,4',
        p1TeamLabel: `P1:${hashTeam('vgc-team-1-1')}`,
        p2TeamLabel: hashTeam('vgc-team-3-2'),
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
        completedAt: now + 60,
      },
    });

    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      auth: new auth.Auth({db, config: AUTH_CFG}),
    });
    const srv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
      const snap = await client.getPlayableLadders();
      const vgcSnap = snap.ladders.find(l => l.id === vgcId);
      expect(vgcSnap).toBeDefined();
      expect(vgcSnap!.pairAggregates).toEqual([
        expect.objectContaining({
          lowVersionId: versions[0].versionId,
          highVersionId: versions[1].versionId,
          lowKnown: 1,
          highKnown: 0,
        }),
      ]);
      const r1 = vgcSnap!.roster!.find(r => r.agentId === versions[0].agentId);
      const r3 = vgcSnap!.roster!.find(r => r.agentId === versions[2].agentId);
      expect(r1?.teamUses).toEqual([1, 0]);
      expect(r3?.teamUses).toEqual([0, 1]);
      expect(vgcSnap!.poolExposure?.byVersion[versions[0].versionId][versions[0].agentId])
        .toBeCloseTo(-0.5);
      expect(vgcSnap!.poolExposure?.byVersion[versions[0].versionId][versions[1].agentId])
        .toBeCloseTo(0.5);
      expect(vgcSnap!.poolExposure?.byRoster[versions[2].agentId]).toBeCloseTo(-0.5);
      expect(vgcSnap!.poolExposure?.byRoster[versions[3].agentId]).toBeCloseTo(0.5);

      // Non-pools ladders must omit pools-only balance fields.
      const rbySnap = snap.ladders.find(l => l.id === 'gen1ou20261109');
      expect(rbySnap).toBeDefined();
      expect(rbySnap!.roster).toBeUndefined();
      expect(rbySnap!.poolExposure).toBeUndefined();
      for (const p of rbySnap!.pairAggregates) {
        expect(p.lowKnown).toBeUndefined();
        expect(p.highKnown).toBeUndefined();
      }
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('serves activated tournament OCI authToken until scrubbed by archived callback',
    async () => {
      db.upsertTournament({
        id: 't-art',
        name: 'Artifact Cup',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: 1_760_200_000,
        status: 'scheduled',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'L4',
      });
      const a1 = db.getAgentBySlug('0-error')!;
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '2.0.1',
        package: 'oci',
        url: 'ghcr.io/pkmn/z:2.0.1',
        sha256: SHA,
        authTokenEncoding: encryptSecret('ghp_tourney_secret', AUTH_CFG.sessionSecret),
        ladderIds: [],
        tournamentIds: ['t-art'],
        now: 1_760_000_010,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: 1_760_000_020});
      db.activateStagedVersion({versionId: v1.id, agentId: a1.id, now: 1_760_000_030});

      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        auth: new auth.Auth({db, config: AUTH_CFG}),
      });
      const srv = await startTestServer(app);
      try {
        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        const artifact = await client.getActivatedArtifact(v1.id);
        expect(artifact.authToken).toBe('ghp_tourney_secret');

        await client.markArtifactArchived(v1.id);
        expect(db.getVersionById(v1.id)?.authTokenEncoding).toBeUndefined();
        const afterArchive = await client.getActivatedArtifact(v1.id);
        expect(afterArchive.authToken).toBeUndefined();
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('GET /api/arena/artifacts/:id falls back to SESSION_SECRET without options.auth',
    async () => {
      const prevSecret = process.env.SESSION_SECRET;
      process.env.SESSION_SECRET = AUTH_CFG.sessionSecret;
      try {
        db.upsertTournament({
          id: 't-env',
          name: 'Env Cup',
          format: 'gen9ou',
          version: '0.11.0',
          startsAt: 1_760_200_000,
          status: 'scheduled',
          gamesPerMatchup: 2,
          parallelTables: 1,
          hardware: 'L4',
        });
        const a1 = db.getAgentBySlug('0-error')!;
        const v1 = db.createSubmission({
          agentId: a1.id,
          version: '2.1.0',
          package: 'oci',
          url: 'ghcr.io/pkmn/z:2.1.0',
          sha256: SHA,
          authTokenEncoding: encryptSecret('ghp_env_fallback', AUTH_CFG.sessionSecret),
          ladderIds: [],
          tournamentIds: ['t-env'],
          now: 1_760_000_010,
        });
        db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: 1_760_000_020});
        db.activateStagedVersion({versionId: v1.id, agentId: a1.id, now: 1_760_000_030});

        const app = polka();
        const ctrl = arena.register(app, {db, arenaSecret: ARENA_SECRET, publicDir: tmpDir});
        const srv = await startTestServer(app);
        try {
          const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
          const artifact = await client.getActivatedArtifact(v1.id);
          expect(artifact.authToken).toBe('ghp_env_fallback');
        } finally {
          ctrl.close();
          await srv.close();
        }
      } finally {
        if (prevSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = prevSecret;
      }
    });

  test('broadcast off completion triggers onUpdate plus live battle stream', async () => {
    db.upsertTournament({
      id: '2',
      name: 'Tour 2',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_760_000_000,
      status: 'running',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'L4',
    });
    const updates: string[] = [];
    const app = polka();
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      publicDir: tmpDir,
      onUpdate: kind => {
        updates.push(kind);
      },
    });
    const srv = await startTestServer(app);
    let sse: Awaited<ReturnType<typeof openPersistentSse>> | undefined;
    try {
      sse = await openPersistentSse(srv.baseUrl, '/api/battles/stream');
      const snap = await sse.waitForEvent('snapshot');
      expect(snap.data.runningTournament).toBeDefined();

      const res = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/tournaments/2/broadcast',
        ARENA_SECRET,
        {off: true, tournamentStatus: 'completed'}
      );
      expect(res.status).toBe(200);
      expect(updates).toContain('tournament-status');

      const liveEvt = await sse.waitForEvent('live');
      expect(liveEvt.data.runningTournament).toBeUndefined();
    } finally {
      await sse?.close();
      ctrl.close();
      await srv.close();
    }
  });

  test('accepts multi-game tournament game-complete payloads exceeding 1 MiB', async () => {
    const a1 = db.getAgentBySlug('0-error')!;
    const a2 = db.getAgentBySlug('foul-play')!;
    const v1 = db.createSubmission({
      agentId: a1.id,
      version: '1.0.0',
      package: 'oci',
      url: 'ghcr.io/pkmn/a:1',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    const v2 = db.createSubmission({
      agentId: a2.id,
      version: '1.0.0',
      package: 'oci',
      url: 'ghcr.io/pkmn/b:1',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_000,
    });
    db.upsertTournament({
      id: '3',
      name: 'Bo3 Tour',
      format: 'gen9ou@@@Best of = 3',
      version: '0.11.0',
      startsAt: 1_760_000_000,
      status: 'running',
      gamesPerMatchup: 2,
      parallelTables: 1,
      hardware: 'L4',
    });
    db.upsertTournamentEntrant({tournamentId: '3', agentId: a1.id, versionId: v1.id, seed: 1});
    db.upsertTournamentEntrant({tournamentId: '3', agentId: a2.id, versionId: v2.id, seed: 2});
    const app = polka();
    const ctrl = arena.register(app, {db, arenaSecret: ARENA_SECRET, publicDir: tmpDir});
    const srv = await startTestServer(app);
    try {
      const logChunk = `${'|turn|1\n'.repeat(50_000)}`; // ~400 KiB each -> ~1.2 MiB total
      const res = await apiJson(
        srv.baseUrl,
        'POST',
        '/api/arena/tournaments/3/game-complete',
        ARENA_SECRET,
        {
          game: {
            id: 'tour3-g0001',
            stage: 'Round Robin',
            cycle: 1,
            matchupGame: 1,
            outcome: 'W',
            p1: {versionId: v1.id},
            p2: {versionId: v2.id},
            games: [1, 2, 3].map(gameNumber => ({
              gameNumber,
              seed: `1,2,3,${gameNumber}`,
              outcome: gameNumber === 2 ? 'L' : 'W',
              turns: 20,
              endReason: 'win',
              p1: {bankSeconds: 120, meanTurnMillis: 100, peakRam: 128},
              p2: {bankSeconds: 120, meanTurnMillis: 100, peakRam: 128},
            })),
            completedAt: 1_760_000_100,
          },
          logs: [logChunk, logChunk, logChunk],
        }
      );
      expect(res.status).toBe(200);
      expect(
        fs.existsSync(path.join(tmpDir, 'arena', 'tournaments', '3', 'tour3-g0001-g3.log.json'))
      ).toBe(true);
    } finally {
      ctrl.close();
      await srv.close();
    }
  });

  test('POST /api/arena/alert dispatches Bearer-authenticated alerts via Client.sendAlert',
    async () => {
      const received: arena.StaffAlertPayload[] = [];
      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        now: () => 1_760_005_000,
        onStaffAlert: alert => {
          received.push(alert);
        },
      });
      const srv = await startTestServer(app);
      try {
        const unauth = await fetch(`${srv.baseUrl}/api/arena/alert`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({key: 'test', message: 'nope'}),
        });
        expect(unauth.status).toBe(401);

        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        const res = await client.sendAlert({
          key: 'arena-archive',
          message: 'Nightly arena archive failed (exit 1)',
          detail: 'Operation not permitted',
        });
        expect(res).toEqual({ok: true});
        expect(received).toEqual([{
          key: 'arena-archive',
          message: 'Nightly arena archive failed (exit 1)',
          detail: 'Operation not permitted',
        }]);
        expect(ctrl.getState().lastContactAt).toBe(1_760_005_000);
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('fires live match/tournament callbacks once per active game while exposing active state',
    async () => {
      const liveMatches: string[] = [];
      const liveTourneyGames: arena.LiveTournamentGame[] = [];
      db.upsertTournament({
        id: 't-watch',
        name: 'Watch Cup',
        format: 'gen9championsvgc2026regmc',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 2,
        hardware: 'L4',
        status: 'running',
        startsAt: 1_760_000_000,
      });

      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        now: () => 1_760_006_000,
        onLiveMatch: match => {
          liveMatches.push(match.matchId);
        },
        onLiveTournamentGame: game => {
          liveTourneyGames.push(game);
        },
      });
      const srv = await startTestServer(app);
      try {
        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        const baseSlot = (slug: string, name: string) => ({
          slug,
          name,
          version: '1.0',
          bankSeconds: 150,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 256,
        });

        // Match 1: Turn 1, Turn 2, Game 2 -> fires onLiveMatch once.
        await client.sendHeartbeat({
          heartbeatSeq: 1,
          matchId: 'm-watch-1',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: 1,
          turnStartedAt: 1_760_006_000,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: baseSlot('0-error', '0 ERROR'),
          p2: baseSlot('foul-play', 'Foul Play'),
        });
        await client.sendHeartbeat({
          heartbeatSeq: 2,
          matchId: 'm-watch-1',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 2,
          turn: 1,
          turnStartedAt: 1_760_006_010,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: baseSlot('0-error', '0 ERROR'),
          p2: baseSlot('foul-play', 'Foul Play'),
        });
        // Match 2 -> fires again.
        await client.sendHeartbeat({
          heartbeatSeq: 3,
          matchId: 'm-watch-2',
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          game: 1,
          turn: 1,
          turnStartedAt: 1_760_006_020,
          turnBudgetSeconds: 150,
          incrementSeconds: 10,
          p1: baseSlot('0-error', '0 ERROR'),
          p2: baseSlot('foul-play', 'Foul Play'),
        });
        expect(liveMatches).toEqual(['m-watch-1', 'm-watch-2']);

        // Tournament broadcast: load g1, append g1, load g1 game 2 (same gameId) -> fires once.
        const tPlayer = (slug: string, name: string) => ({
          slug,
          name,
          version: '1.0',
          bankSeconds: 150,
          thinking: true,
          incrementSeconds: 10,
        });
        await client.sendTournamentBroadcast('t-watch', {
          table: 2,
          mode: 'load',
          label: 'Table 2',
          gameId: 'tw-g1',
          stage: 'Round Robin',
          game: 1,
          bestOf: 3,
          p1: tPlayer('0-error', '0 ERROR'),
          p2: tPlayer('foul-play', 'Foul Play'),
          lines: ['|turn|1'],
        });
        await client.sendTournamentBroadcast('t-watch', {
          table: 2,
          mode: 'append',
          lines: ['|turn|2'],
        });
        await client.sendTournamentBroadcast('t-watch', {
          table: 2,
          mode: 'load',
          label: 'Table 2',
          gameId: 'tw-g1',
          stage: 'Round Robin',
          game: 2,
          bestOf: 3,
          p1: tPlayer('0-error', '0 ERROR'),
          p2: tPlayer('foul-play', 'Foul Play'),
          lines: ['|turn|1'],
        });
        expect(liveTourneyGames).toHaveLength(1);
        expect(liveTourneyGames[0]).toMatchObject({
          tournamentId: 't-watch',
          tournamentName: 'Watch Cup',
          table: 2,
          gameId: 'tw-g1',
          stage: 'Round Robin',
        });
        expect(ctrl.getActiveTournamentGames()).toHaveLength(1);

        // Next game on Table 2 fires again; going idle clears active games.
        await client.sendTournamentBroadcast('t-watch', {
          table: 2,
          mode: 'load',
          label: 'Table 2',
          gameId: 'tw-g2',
          stage: 'Superfinal',
          p1: tPlayer('foul-play', 'Foul Play'),
          p2: tPlayer('0-error', '0 ERROR'),
          lines: ['|turn|1'],
        });
        expect(liveTourneyGames.map(g => g.gameId)).toEqual(['tw-g1', 'tw-g2']);

        await client.sendTournamentBroadcast('t-watch', {table: 2, idle: true});
        expect(ctrl.getActiveTournamentGames()).toEqual([]);
      } finally {
        ctrl.close();
        await srv.close();
      }
    });

  test('marks setLiveDiagnostic targetName switch within same format as transition', () => {
    const app = polka();
    const transitions: boolean[] = [];
    const ctrl = arena.register(app, {
      db,
      arenaSecret: 'test-diagnostic-secret',
      onDiagnosticLive: (_payload, transition) => transitions.push(transition),
    });
    try {
      const base: arena.DiagnosticLivePayload = {
        versionId: 42,
        agentId: 1,
        agentSlug: '0-error',
        agentName: '0 ERROR',
        version: '1.0.0',
        format: 'gen9ou',
        targetName: 'Tournament #1: Gen 9 OU',
        phase: 'battle',
        turn: 1,
        turnStartedAt: 1_760_000_000,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1: {name: '0 ERROR (P1)', version: '1.0.0', bankSeconds: 150, thinking: true},
        p2: {name: '0 ERROR (P2)', version: '1.0.0', bankSeconds: 150, thinking: false},
        lines: ['|turn|1'],
      };
      ctrl.setLiveDiagnostic(base);
      ctrl.setLiveDiagnostic({...base, turn: 2});
      ctrl.setLiveDiagnostic({...base, targetName: 'Tournament #2: Gen 9 OU', turn: 1});
      expect(transitions).toEqual([true, false, true]);
    } finally {
      ctrl.close();
    }
  });

  test('reports onHeartbeat transition flag accurately across live match lifecycle', async () => {
    const app = polka();
    const transitions: Array<boolean | undefined> = [];
    const ctrl = arena.register(app, {
      db,
      arenaSecret: ARENA_SECRET,
      onHeartbeat: info => transitions.push(info.transition),
    });
    const localSrv = await startTestServer(app);
    try {
      const client = new arena.Client({serverUrl: localSrv.baseUrl, arenaSecret: ARENA_SECRET});
      const p1 = {
        slug: '0-error',
        name: '0 ERROR',
        version: '1.0.0',
        bankSeconds: 140,
        lastTurnMillis: 100,
        meanTurnMillis: 100,
        ram: 512,
      };
      const p2 = {
        slug: 'foul-play',
        name: 'Foul Play',
        version: '1.0.0',
        bankSeconds: 140,
        lastTurnMillis: 100,
        meanTurnMillis: 100,
        ram: 512,
      };
      // idle -> live (true)
      await client.sendHeartbeat({
        heartbeatSeq: 1,
        matchId: 'hb-trans-1',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        phase: 'battle',
        turn: 1,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_000,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1,
        p2,
      });
      // same game, next turn (false)
      await client.sendHeartbeat({
        heartbeatSeq: 2,
        matchId: 'hb-trans-1',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 1,
        phase: 'battle',
        turn: 2,
        activeSlot: 'p2',
        turnStartedAt: 1_760_000_005,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1,
        p2,
      });
      // game 1 -> game 2 (true)
      await client.sendHeartbeat({
        heartbeatSeq: 3,
        matchId: 'hb-trans-1',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        game: 2,
        phase: 'battle',
        turn: 1,
        activeSlot: 'p1',
        turnStartedAt: 1_760_000_010,
        turnBudgetSeconds: 150,
        incrementSeconds: 15,
        p1,
        p2,
      });
      // live -> idle (true)
      await client.sendHeartbeat({heartbeatSeq: 4, idle: true});

      expect(transitions).toEqual([true, false, true, true]);
    } finally {
      ctrl.close();
      await localSrv.close();
    }
  });
});

describe('nginx & deploy maintenance config', () => {
  test('nginx serves 503 maintenance page and JSON when .maintenance exists', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    expect(conf).toContain('map $uri $maintenance_mode {');
    expect(conf).toContain('~^/\\.well-known/ exempt;');
    expect(conf).toContain('~^/api/ json;');
    expect(conf).toContain('~\\.json$ json;');
    expect(conf).toContain('error_page 502 /502.html;');
    expect(conf).toContain('error_page 552 =503 @maintenance_html;');
    expect(conf).toContain('error_page 553 =503 @maintenance_json;');
    expect(conf).toContain('if (-f /home/pkmn/ai/.maintenance) {');
    expect(conf).toContain('location ~ ^/(400|401|403|404|500|502|503|504|maintenance)\\.html$ {');

    const htmlIdx = conf.indexOf('location @maintenance_html {');
    const jsonIdx = conf.indexOf('location @maintenance_json {');
    expect(htmlIdx).toBeGreaterThan(0);
    expect(jsonIdx).toBeGreaterThan(htmlIdx);
    const htmlEnd = conf.indexOf('\n\t}', htmlIdx) + 3;
    const htmlBlock = conf.slice(htmlIdx, htmlEnd);
    expect(htmlBlock).toContain('default_type text/html;');
    expect(htmlBlock).toContain('if ($request_method !~ ^(GET|HEAD)$) {');
    expect(htmlBlock).toContain('return 503;');
    expect(htmlBlock).toContain('try_files /maintenance.html =503;');
    expect(htmlBlock).toContain('add_header Retry-After "30" always;');
    expect(htmlBlock).toContain('add_header Cache-Control "no-store" always;');
    const jsonEnd = conf.indexOf('\n\t}', jsonIdx) + 3;
    const jsonBlock = conf.slice(jsonIdx, jsonEnd);
    expect(jsonBlock).toContain('default_type application/json;');
    expect(jsonBlock).toContain('add_header Retry-After "30" always;');
    expect(jsonBlock).toContain('add_header Cache-Control "no-store" always;');
    expect(jsonBlock).toContain('return 503 \'{"error":"Planned maintenance in progress"}\';');
  });

  test('deploy toggles .maintenance around server restarts', () => {
    const script = fs.readFileSync(root('deploy'), 'utf8');
    expect(script).toContain('trap clear_maintenance EXIT');
    expect(script).toContain('if [ ! -e .maintenance ]; then');
    const enableMatch = /\benable_maintenance\n\s+sudo service pkmn\.ai-server restart/.exec(
      script
    );
    const enableIdx = enableMatch?.index ?? -1;
    const verifyIdx = script.indexOf('if ! verify_server; then');
    const clearIdx = script.indexOf('\nclear_maintenance\n');
    expect(enableIdx).toBeGreaterThan(0);
    expect(verifyIdx).toBeGreaterThan(enableIdx);
    expect(clearIdx).toBeGreaterThan(verifyIdx);
  });

  test('renderMaintenancePage emits self-contained HTML without nav or canonical', () => {
    const html = renderMaintenancePage();
    expect(html).toContain('<title>Maintenance | pkmn.ai</title>');
    expect(html).toContain('Scheduled maintenance — back shortly');
    expect(html).toContain('is briefly down for a planned update. Please try again in a moment.');
    expect(html).toContain('See <a href="/chat">Discord</a> for updates.');
    expect(html).not.toContain('<h2');
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('id="top-nav"');
  });

  test('built WIP static pages emit robots noindex', () => {
    const noindexRe = new RegExp(
      '<meta\\b[^>]*\\bname="robots"[^>]*\\bcontent="noindex"' +
      '|<meta\\b[^>]*\\bcontent="noindex"[^>]*\\bname="robots"'
    );
    for (const rel of [
      'background/index.html',
      'concepts/baselines/index.html',
      'concepts/complexity/index.html',
      'concepts/engines/index.html',
      'concepts/protocol/index.html',
    ]) {
      const html = fs.readFileSync(root('public', rel), 'utf8');
      expect(html).toMatch(noindexRe);
    }
  });

  test('finished static pages stay indexable with unique meta descriptions', () => {
    const seenDescriptions = new Set<string>();
    for (const rel of [
      'index.html',
      'concepts/index.html',
      'concepts/variants/index.html',
      'glossary/index.html',
      'research/index.html',
      'arena/rules/index.html',
      'release/index.html',
    ]) {
      const html = fs.readFileSync(root('public', rel), 'utf8');
      expect(html).not.toContain('noindex');
      const desc =
        /<meta\b[^>]*\bname="description"[^>]*\bcontent="([^"]+)"/.exec(html)?.[1] ??
        /<meta\b[^>]*\bcontent="([^"]+)"[^>]*\bname="description"/.exec(html)?.[1];
      expect(desc).toBeTruthy();
      expect(desc).not.toBe('The home of competitive Pokémon artificial intelligence');
      seenDescriptions.add(desc!);
    }
    expect(seenDescriptions.size).toBe(7);
  });

  test('public/robots.txt declares sitemap with crawler disallows', () => {
    const robots = fs.readFileSync(root('public', 'robots.txt'), 'utf8');
    expect(robots).toContain('Sitemap: https://pkmn.ai/sitemap.xml');
    expect(robots).toContain('Disallow: /api/');
    expect(robots).toContain('Disallow: /admin');
    expect(robots).not.toContain('Disallow: /wiki');
  });

  test('nginx.conf configures SEO redirects with robots headers', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    expect(conf).toContain('location = /robots.txt {');
    expect(conf).toContain('location = /sitemap.xml {');
    expect(conf).toContain('add_header X-Robots-Tag "noindex" always;');
    expect(conf).toContain(
      'rewrite ^/(?:papers|agents)$ https://pkmn.ai/projects/ permanent;'
    );
    expect(conf).toContain(
      'rewrite ^/rules(?:/(?:index\\.html)?)?$ https://pkmn.ai/arena/rules/ permanent;'
    );
    expect(conf).toContain('location ^~ /arena/rules/ {');
  });

  test('homepage emits canonical link with Schema.org JSON-LD', () => {
    const homeHtml = fs.readFileSync(root('public', 'index.html'), 'utf8');
    const canonicalRe = new RegExp(
      '<link\\b[^>]*\\bhref="https://pkmn\\.ai/"[^>]*\\brel="canonical"' +
      '|<link\\b[^>]*\\brel="canonical"[^>]*\\bhref="https://pkmn\\.ai/"'
    );
    expect(homeHtml).toMatch(canonicalRe);
    expect(homeHtml).not.toMatch(/\b(?:og:|twitter:)/);
    const ldMatch =
      /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/.exec(homeHtml);
    expect(ldMatch).not.toBeNull();
    const ld = JSON.parse(ldMatch![1]) as {
      '@context': string;
      '@graph': Array<{'@type': string; keywords?: string[]}>;
    };
    expect(ld['@context']).toBe('https://schema.org');
    expect(ld['@graph'].map(n => n['@type'])).toEqual(['WebSite', 'Organization']);
    expect(ld['@graph'][0].keywords).toEqual(expect.arrayContaining([
      'competitive Pokémon AI',
      'Pokémon battle AI',
      'Pokémon battling AI',
      'Pokémon ladder AI',
    ]));
  });

  test('static hub pages emit Schema.org JSON-LD with secondary keywords', () => {
    for (const {rel, type, url} of [
      {rel: 'concepts/index.html', type: 'CollectionPage', url: 'https://pkmn.ai/concepts/'},
      {rel: 'glossary/index.html', type: 'DefinedTermSet', url: 'https://pkmn.ai/glossary/'},
      {rel: 'research/index.html', type: 'CollectionPage', url: 'https://pkmn.ai/research/'},
    ]) {
      const html = fs.readFileSync(root('public', rel), 'utf8');
      const ldMatch =
        /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      expect(ldMatch).not.toBeNull();
      const ld = JSON.parse(ldMatch![1]) as {'@type': string; url: string; keywords?: string[]};
      expect(ld['@type']).toBe(type);
      expect(ld.url).toBe(url);
      expect(ld.keywords).toContain('Pokémon battling AI');
    }
  });

  test('emits title tagline suffix only on the homepage', () => {
    const suffix = ' — the home of competitive Pokémon AI';
    const homeHtml = fs.readFileSync(root('public', 'index.html'), 'utf8');
    expect(homeHtml).toContain(`<title>pkmn.ai${suffix}</title>`);
    for (const rel of [
      'concepts/index.html',
      'concepts/variants/index.html',
      'glossary/index.html',
      'projects/index.html',
      'research/index.html',
      'arena/rules/index.html',
      'arena/viewer/index.html',
      'release/index.html',
    ]) {
      const html = fs.readFileSync(root('public', rel), 'utf8');
      expect(html).not.toContain(suffix);
    }
  });
});

describe('buildMatchmakingSnapshot', () => {
  function seedThreeEntrantLadder(status: 'active' | 'settling') {
    const db = new Database(':memory:');
    db.syncLaddersFromYaml(LADDERS_YAML, 1000);
    syncQualifiedProjects(db, undefined, 1000);
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const agents = db.getAllActiveAgents().slice(0, 3);
    const versions = agents.map((ag, idx) => {
      const dev = db.getDevelopersForAgent(ag.id)[0];
      const sub = db.createSubmission({
        agentId: ag.id,
        developerId: dev.id,
        version: `1.0.${idx}`,
        package: 'bundle',
        url: `https://example.com/${idx}.tar.zst`,
        sha256: `${idx + 1}`.repeat(64),
        ladderIds: [rby.id],
        now: 1000 + idx,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1010 + idx});
      return {agent: ag, version: sub};
    });
    if (status === 'settling') db.setLadderStatus(rby.id, 'settling', 1020);
    return {db, rby, versions};
  }

  test('falls back to DB sequence counts without a scheduler snapshot', () => {
    const {db, rby} = seedThreeEntrantLadder('active');
    try {
      const snap = arena.buildMatchmakingSnapshot(db);
      expect(snap.hasResidency).toBe(false);
      expect(snap.globalMatchCount).toBe(0);
      const rbySnap = snap.playableLadders.find(l => l.id === rby.id)!;
      expect(rbySnap.residency.hotCount).toBe(0);
      expect(rbySnap.residency.coldCount).toBe(0);
      expect(rbySnap.topPair?.breakdown.residency).toBe(1.0);
    } finally {
      db.close();
    }
  });

  test('includes settling ladders in playableLadders by default', () => {
    const {db, rby} = seedThreeEntrantLadder('settling');
    try {
      const snap = arena.buildMatchmakingSnapshot(db);
      expect(snap.playableLadders.map(l => l.id)).toContain(rby.id);
    } finally {
      db.close();
    }
  });

  test('excludes unavailableVersionIds from playable matchmaking entrants', () => {
    const {db, rby, versions} = seedThreeEntrantLadder('active');
    try {
      const [first, , third] = versions;
      const snap = arena.buildMatchmakingSnapshot(db, {
        scheduler: {
          globalMatchCount: 4,
          lastMatchByLadder: {[rby.id]: 2},
          hotVersionIds: [first.version.id],
          unavailableVersionIds: [third.version.id],
        },
      });
      const rbySnap = snap.playableLadders.find(l => l.id === rby.id)!;
      expect(rbySnap.activeCount).toBe(2);
      expect(rbySnap.residency.hotCount).toBe(1);
      expect(rbySnap.residency.coldCount).toBe(1);
      expect(rbySnap.residency.unavailableAgents).toEqual([
        {name: third.agent.name, version: third.version.version},
      ]);
    } finally {
      db.close();
    }
  });

  test('leaves nextGlobalLadderId unset when 100%-weighted ladder is unplayable', () => {
    const {db, rby, versions} = seedThreeEntrantLadder('active');
    try {
      db.setLadderWeights({[rby.id]: 100}, 1050);
      const snap = arena.buildMatchmakingSnapshot(db, {
        scheduler: {
          globalMatchCount: 4,
          lastMatchByLadder: {[rby.id]: 2},
          hotVersionIds: [],
          unavailableVersionIds: [versions[0].version.id, versions[1].version.id],
        },
      });
      expect(snap.playableLadders).toEqual([]);
      expect(snap.configuredLadderWeightTotal).toBe(100);
      expect(snap.nextGlobalLadderId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('anchors ladderWeightStep to DB match count when scheduler globalMatchCount drifts', () => {
    const {db, rby, versions} = seedThreeEntrantLadder('active');
    try {
      db.syncLaddersFromYaml(`
- name: SV
  format: gen9ou
  version: '0.11.0'
  id: gen9ou20261109
  team: harvested
  status: active
`, 1000);
      const sv = db.getActiveLadderBySlot('sv')!;
      for (const {version} of versions.slice(0, 2)) {
        db.db.prepare(`
          INSERT INTO ladder_entries (
            ladder_id, version_id, role, is_anchor, elo, se, gxe, matches
          ) VALUES (?, ?, 'champion', 0, 1500, 100, 50, 0)
        `).run(sv.id, version.id);
      }
      // Weight RBY 50% at 0 DB matches (epoch 0): step 0 picks RBY, step 1 picks normal.
      db.setLadderWeights({[rby.id]: 50}, 1050);
      // Runner scheduler counter is ahead by 1 (e.g. in-flight or aborted match).
      const snap = arena.buildMatchmakingSnapshot(db, {
        scheduler: {
          globalMatchCount: 1,
          lastMatchByLadder: {[rby.id]: 1},
          hotVersionIds: [],
          unavailableVersionIds: [],
        },
      });
      expect(snap.globalMatchCount).toBe(1);
      expect(snap.ladderWeightEpoch).toBe(0);
      expect(snap.ladderWeightStep).toBe(0);
      expect(snap.nextGlobalLadderId).toBe(rby.id);
    } finally {
      db.close();
    }
  });
});

describe('sanitizeWinHistory telemetry privacy', () => {
  test('strips search telemetry metrics from sanitized winHistory points', () => {
    const out = arena.sanitizeWinHistory(
      [
        {
          turn: 1,
          p1: 0.62,
          p2: 0.38,
          p1Depth: 9,
          p2Depth: 8,
          p1Nodes: 120000,
          p2Nodes: 95000,
          p1Nps: 80000,
          p2Nps: 72000,
        },
        {
          turn: 2,
          p1Depth: 10,
          p1Nodes: 150000,
        },
      ],
      undefined,
      () => 0.5
    );
    expect(out).toHaveLength(1);
    expect(out![0].turn).toBe(1);
    expect(out![0].p1).toBeDefined();
    expect(out![0].p2).toBeDefined();
    expect(out![0].p1Depth).toBeUndefined();
    expect(out![0].p2Depth).toBeUndefined();
    expect(out![0].p1Nodes).toBeUndefined();
    expect(out![0].p2Nodes).toBeUndefined();
    expect(out![0].p1Nps).toBeUndefined();
    expect(out![0].p2Nps).toBeUndefined();
  });

  test('redacts search telemetry from live pools heartbeat winHistory', async () => {
    const db = new Database(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-api-priv-'));
    try {
      db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
      syncQualifiedProjects(db, undefined, 1_760_000_000);
      const vgc = db.getCurrentLadders().find(l => l.slot === 'vgc')!;
      const app = polka();
      const ctrl = arena.register(app, {
        db,
        arenaSecret: ARENA_SECRET,
        publicDir: tmpDir,
        now: () => 1_760_000_301,
        random: () => 0.5,
      });
      const srv = await startTestServer(app);
      try {
        const client = new arena.Client({serverUrl: srv.baseUrl, arenaSecret: ARENA_SECRET});
        await client.sendHeartbeat({
          heartbeatSeq: 1,
          matchId: 'vgc-privacy-telemetry',
          ladderId: vgc.id,
          format: vgc.format,
          game: 1,
          turn: 2,
          activeSlot: 'p1',
          turnStartedAt: 1_760_000_299,
          turnBudgetSeconds: 150,
          incrementSeconds: 15,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 145,
            lastTurnMillis: 300,
            meanTurnMillis: 300,
            ram: 800,
            info: {win: 0.64, depth: 8, nodes: 50000, nps: 90000},
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 142,
            lastTurnMillis: 25,
            meanTurnMillis: 25,
            ram: 512,
            info: {win: 0.36, depth: 6, nodes: 18000, nps: 42000},
          },
          winHistory: [
            {
              turn: 1,
              p1: 0.55,
              p2: 0.45,
              p1Depth: 7,
              p2Depth: 6,
              p1Nodes: 41000,
              p2Nodes: 15000,
              p1Nps: 82000,
              p2Nps: 39000,
            },
            {
              turn: 2,
              p1: 0.64,
              p2: 0.36,
              p1Depth: 8,
              p2Depth: 6,
              p1Nodes: 50000,
              p2Nodes: 18000,
              p1Nps: 90000,
              p2Nps: 42000,
            },
          ],
        });
        const live = ctrl.getLiveDocument(1_760_000_302).live!;
        expect(live.winHistory).toHaveLength(2);
        for (const pt of live.winHistory!) {
          expect(pt.p1Depth).toBeUndefined();
          expect(pt.p2Depth).toBeUndefined();
          expect(pt.p1Nodes).toBeUndefined();
          expect(pt.p2Nodes).toBeUndefined();
          expect(pt.p1Nps).toBeUndefined();
          expect(pt.p2Nps).toBeUndefined();
        }
      } finally {
        await srv.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});
