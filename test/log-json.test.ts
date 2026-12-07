import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import {Teams} from '@pkmn/sim';

import * as arbiter from '../arena/arbiter';
import * as archive from '../arena/archive';
import * as arenaDb from '../arena/db';
import * as mainDb from '../db';
import * as protocol from '../server/protocol';
import * as sim from '../server/sim';
import {convertLegacyLogToJson, parseCliArgs, runBackfill} from '../tools/backfill-logs';

const SIMPLE_AGENT_CODE = [
  '#!/usr/bin/env node',
  'const readline = require("readline");',
  'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
  'process.stdout.write("/ready\\n");',
  'rl.on("line", line => {',
  '  if (!line.startsWith("|request|")) return;',
  '  const raw = line.slice("|request|".length).trim();',
  '  if (!raw) return;',
  '  let req; try { req = JSON.parse(raw); } catch { return; }',
  '  if (req.wait) return;',
  '  process.stdout.write("/choose default\\n");',
  '});',
].join('\n');

const TEAM_1_PACKED = Teams.pack([
  {
    name: 'Pikachu',
    species: 'Pikachu',
    gender: '',
    item: 'Light Ball',
    ability: 'Static',
    moves: ['Thunderbolt', 'Quick Attack', 'Surf', 'Volt Switch'],
    nature: 'Timid',
    evs: {hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252},
    ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
    level: 80,
  },
]);

const TEAM_2_PACKED = Teams.pack([
  {
    name: 'Charizard',
    species: 'Charizard',
    gender: '',
    item: 'Heavy-Duty Boots',
    ability: 'Blaze',
    moves: ['Flamethrower', 'Air Slash', 'Roost', 'Will-O-Wisp'],
    nature: 'Timid',
    evs: {hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252},
    ivs: {hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31},
    level: 80,
  },
]);

describe('PS .log.json battle logs, inputLog replay, and backfill', () => {
  let tmpDir: string;
  let agentScript: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-log-json-'));
    agentScript = path.join(tmpDir, 'default-agent.js');
    fs.writeFileSync(agentScript, SIMPLE_AGENT_CODE, {mode: 0o755});
  });

  afterAll(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('mapEndReasonToEndType classifies normal, forfeit, or forced endings', () => {
    expect(protocol.mapEndReasonToEndType('win')).toBe('normal');
    expect(protocol.mapEndReasonToEndType('tie')).toBe('normal');
    expect(protocol.mapEndReasonToEndType('timeout')).toBe('forfeit');
    expect(protocol.mapEndReasonToEndType('crash')).toBe('forfeit');
    expect(protocol.mapEndReasonToEndType('oom')).toBe('forfeit');
    expect(protocol.mapEndReasonToEndType('invalid-choice')).toBe('forfeit');
    expect(protocol.mapEndReasonToEndType('tie-1000-turns')).toBe('forced');
  });

  test('computeBattleScoreFromLog tracks faints including Revival Blessing', () => {
    expect(
      protocol.computeBattleScoreFromLog(
        [
          '|faint|p1a: Pikachu',
          '|faint|p2a: Charizard',
          '|faint|p2a: Blastoise',
          '|-heal|p2a: Charizard|50/100|[from] move: Revival Blessing',
        ],
        6,
        6
      )
    ).toEqual([5, 5]);
  });

  test('extractBattleLogLines reads both .log.json payloads or raw line logs', () => {
    const jsonStr = protocol.serializeBattleLogJson(
      protocol.buildBattleLogJson({
        roomid: 'test-0000001a',
        format: 'gen9randombattle',
        seed: '1,2,3,4',
        p1: 'Alpha',
        p2: 'Beta',
        winner: 'Alpha',
        turns: 3,
        p1team: [],
        p2team: [],
        score: [4, 0],
        log: ['|player|p1|Alpha|', '|win|Alpha'],
        timestamp: 1_760_000_000_000,
      })
    );
    expect(protocol.extractBattleLogLines(jsonStr)).toEqual(['|player|p1|Alpha|', '|win|Alpha']);
    expect(protocol.extractBattleLogLines('|player|p1|Alpha|\n|win|Alpha\n')).toEqual([
      '|player|p1|Alpha|',
      '|win|Alpha',
    ]);
  });

  test('rewriteBlindPlayerNames rewrites hazard side tags plus [of] attributions', () => {
    const raw = [
      '|player|p1|Agent A|',
      '|player|p2|Agent B|',
      '|-sidestart|p1: Agent A|move: Stealth Rock',
      '|-sidestart|p2: Agent B|Spikes',
      '|-weather|Sun|[from] ability: Drought|[of] p1: Agent A',
      '|-activate|p1a: Pika|move: Sticky Web|[of] p2: Agent B',
      '|win|Agent A',
    ].join('\n');
    expect(arbiter.rewriteBlindPlayerNames(raw, 'Alpha$1', 'Beta')).toBe([
      '|player|p1|Alpha$1|',
      '|player|p2|Beta|',
      '|-sidestart|p1: Alpha$1|move: Stealth Rock',
      '|-sidestart|p2: Beta|Spikes',
      '|-weather|Sun|[from] ability: Drought|[of] p1: Alpha$1',
      '|-activate|p1a: Pika|move: Sticky Web|[of] p2: Beta',
      '|win|Alpha$1',
    ].join('\n'));
  });

  test('convertLegacyLogToJson reconstructs fields from raw log without DB metadata', () => {
    const rawLog = [
      '|player|p1|Alpha|',
      '|player|p2|Beta|',
      '|teamsize|p1|6',
      '|teamsize|p2|6',
      '|turn|1',
      '|faint|p2a: Mew',
      '|turn|2',
      '|win|Alpha',
    ].join('\n');
    const {json, matchedMetadata} = convertLegacyLogToJson({
      filename: 'custom-tourney-game-1.log',
      rawLog,
      mtimeSeconds: 1_760_000_000,
      ladderId: 'gen9ou',
      localMatches: new Map(),
      vpsMatches: new Map(),
    });
    expect(matchedMetadata).toBe(false);
    const parsed = JSON.parse(json) as protocol.BattleLogJson;
    expect(parsed.roomid).toBe('custom-tourney-game-1');
    expect(parsed.p1).toBe('Alpha');
    expect(parsed.p2).toBe('Beta');
    expect(parsed.winner).toBe('Alpha');
    expect(parsed.turns).toBe(2);
    expect(parsed.score).toEqual([6, 5]);
    expect(parsed.inputLog).toBeUndefined();
    expect(parseCliArgs(['--help']).help).toBe(true);
  });

  test('captured inputLog deterministically replays an entire random battle via @pkmn/sim',
    async () => {
      const seed = 'sodium,0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const {t1Packed, t2Packed} = await sim.sampleRandomPair(
        'gen9randombattle',
        '10,20,30,40',
        '50,60,70,80',
        '0.11.0'
      );
      const game = new arbiter.TimeSlicedArenaGame({
        format: 'gen9randombattle',
        version: '0.11.0',
        seed,
        p1: {spec: {mode: 'native', target: agentScript}, teamPacked: t1Packed},
        p2: {spec: {mode: 'native', target: agentScript}, teamPacked: t2Packed},
        sendUtm: false,
        recordAiLogs: true,
        maxTurns: 30,
        devMode: true,
      });

      const res = await game.run();
      expect(res.endData).toBeDefined();
      const endData = res.endData!;
      expect(endData.seed).toBe(seed);
      expect(endData.p1team).toHaveLength(6);
      expect(endData.p2team).toHaveLength(6);
      expect(endData.inputLog.some(l => l.startsWith('>start '))).toBe(true);
      expect(endData.inputLog.some(l => l.startsWith('>p1 '))).toBe(true);

      const rewrittenLog = arbiter.rewriteBlindPlayerNames(
        res.omniscientLog,
        'Foul Play',
        '0 ERROR'
      );
      const rewrittenInputLog = protocol.rewriteInputLogPlayerNames(
        endData.inputLog,
        'Foul Play',
        '0 ERROR'
      );
      expect(rewrittenInputLog.join('\n')).not.toContain('Agent A');
      expect(rewrittenInputLog.join('\n')).not.toContain('Agent B');

      const logJson = protocol.buildBattleLogJson({
        roomid: 'gen9randombattle20261109-0000001a',
        format: 'gen9randombattle',
        simVersion: '0.11.0',
        seed: endData.seed,
        p1: 'Foul Play',
        p2: '0 ERROR',
        winner: res.winner === 'p1' ? 'Foul Play' : res.winner === 'p2' ? '0 ERROR' : '',
        turns: endData.turns,
        p1team: endData.p1team,
        p2team: endData.p2team,
        score: endData.score,
        inputLog: rewrittenInputLog,
        log: rewrittenLog.replace(/\n$/, '').split('\n'),
        p1rating: {elo: 1520, se: 40, games: 20},
        p2rating: {elo: 1480, se: 42, games: 18},
        endReason: res.endReason,
        timestamp: 1_760_000_000_000,
      });

      // Replay `logJson.inputLog` into a fresh `@pkmn/sim` BattleStream and confirm exact match.
      const replay = sim.createBattle('0.11.0');
      const drain = (async () => {
        for await (const chunk of replay.streams.omniscient) {
          void chunk;
        }
      })();
      for (const line of logJson.inputLog!) {
        await replay.write(line);
      }
      await drain;
      const replayedEnd = replay.getEndData();
      const replayedLog = replay.getLog();
      await replay.destroy();

      // Strip timestamps (`|t:|`) and Arena-injected `|ai|` lines when comparing simulator output.
      const stripMeta = (lines: readonly string[]) =>
        lines.filter(l => !l.startsWith('|t:|') && !l.startsWith('|ai|'));

      expect(stripMeta(replayedLog)).toEqual(stripMeta(logJson.log));
      expect(replayedEnd?.score).toEqual(logJson.score);
      expect(replayedEnd?.turns).toBe(logJson.turns);
      expect(replayedEnd?.seed).toBe(logJson.seed);
    }, 15_000);

  test('runBackfill upgrades legacy archives into .log.json with seed, teams, and Elo',
    async () => {
      const workDir = fs.mkdtempSync(path.join(tmpDir, 'backfill-'));
      const arenaDbPath = path.join(workDir, 'arena.sqlite');
      const vpsDbRawPath = path.join(workDir, 'vps.sqlite');
      const vpsDbZstPath = path.join(workDir, 'vps.sqlite.zst');
      const logsDir = path.join(workDir, 'logs');
      const publicDir = path.join(workDir, 'public-ladders');

      const seed1 = 'sodium,aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const seed2 = '11,22,33,44';
      const seed3 = '55,66,77,88';

      // Seed Mac mini local_matches DB
      const adb = new arenaDb.Database(arenaDbPath);
      const seedLocalMatch = (id: string, ladderId: string, seed: string, startedAt: number) => {
        adb.createMatchCheckpoint({
          id,
          ladderId,
          format: 'gen9randombattle',
          version: '0.11.0',
          teamMode: 'random',
          seed,
          p1: {
            versionId: 1,
            agentId: 1,
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            mode: 'native',
            target: 'fp',
            teamPacked: TEAM_1_PACKED,
          },
          p2: {
            versionId: 2,
            agentId: 2,
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            mode: 'native',
            target: 'ze',
            teamPacked: TEAM_2_PACKED,
          },
          startedAt,
        });
        adb.checkpointGame1Complete({
          id,
          outcome: 'W',
          turns: 12,
          endReason: 'win',
          p1: {
            bankSeconds: 140,
            ram: 100,
            turnMillis: 50,
            pokemon: [{percent: 80, color: 'green'}],
          },
          p2: {
            bankSeconds: 130,
            ram: 90,
            turnMillis: 60,
            pokemon: [{percent: 0, color: 'fainted'}],
          },
          completedAt: startedAt + 60,
        });
        adb.markMatchCheckpointStatus(id, 'complete', startedAt + 120);
      };
      seedLocalMatch('gen9rand-0000001', 'gen9rand', seed1, 1_764_500_000);
      seedLocalMatch('gen9rand-0000002', 'gen9rand', seed2, 1_764_600_000);
      seedLocalMatch('gen9rand-0000003', 'gen9rand', seed3, 1_764_700_000);
      adb.close();

      // Seed pkmn.ai VPS DB and compress it to .sqlite.zst
      const vdb = new mainDb.Database(vpsDbRawPath);
      vdb.syncLaddersFromYaml([
        '- name: RAND',
        '  id: gen9rand',
        '  format: gen9randombattle',
        "  version: '0.11.0'",
        '  team: random',
        '  status: active',
      ].join('\n'));
      vdb.syncProjectsFromYaml([
        '- name: Foul Play',
        '  active: 2026',
        '  arena: {owners: {pmariglia: pmariglia.535629}}',
        '- name: 0 ERROR',
        '  active: 2026',
        '  arena: {owners: {scheibo: pre.10544}}',
      ].join('\n'));
      vdb.setAgentLadders('foul-play', ['rand']);
      vdb.setAgentLadders('0-error', ['rand']);
      const fpAg = vdb.getAgentBySlug('foul-play')!;
      const zeAg = vdb.getAgentBySlug('0-error')!;
      const fpVer = vdb.createSubmission({
        agentId: fpAg.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/fp.tar.zst',
        sha256: '1'.repeat(64),
        ladderIds: ['gen9rand'],
      });
      const zeVer = vdb.createSubmission({
        agentId: zeAg.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/ze.tar.zst',
        sha256: '2'.repeat(64),
        ladderIds: ['gen9rand'],
      });
      vdb.applySubmissionStatus({versionId: fpVer.id, smokeStatus: 'passed', unpackedBytes: 100});
      vdb.applySubmissionStatus({versionId: zeVer.id, smokeStatus: 'passed', unpackedBytes: 100});
      vdb.recordCompletedMatch({
        match: {
          id: 'gen9rand-0000001',
          ladderId: 'gen9rand',
          p1VersionId: fpVer.id,
          p2VersionId: zeVer.id,
          seed: seed1,
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 12,
          game2Turns: 14,
          game1EndReason: 'win',
          game2EndReason: 'timeout',
          p1Game1PeakRam: 100,
          p1Game2PeakRam: 100,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 0,
          p2Game1BankSeconds: 130,
          p2Game2BankSeconds: 120,
          p1Game1MeanTurnMillis: 50,
          p1Game2MeanTurnMillis: 50,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          p1Game1Pokemon: [{percent: 80, color: 'green'}],
          p2Game1Pokemon: [{percent: 0, color: 'fainted'}],
          // Game 2: Match P1 (Foul Play) is in slot p2 (fainted); P2 (0 ERROR) is in p1 (alive).
          p1Game2Pokemon: [{percent: 0, color: 'fainted'}],
          p2Game2Pokemon: [{percent: 65, color: 'green'}],
          startedAt: 1_764_500_000,
          completedAt: 1_764_500_120,
        },
      });
      vdb.close();
      fs.writeFileSync(vpsDbZstPath, zlib.zstdCompressSync(fs.readFileSync(vpsDbRawPath)));
      fs.rmSync(vpsDbRawPath, {force: true});

      // Build legacy `.log` archives (monthly, daily, flat, loose) + public/private dirs
      const randLogsDir = path.join(logsDir, 'gen9rand');
      const g1Log =
        '|player|p1|Foul Play|\n|player|p2|0 ERROR|\n|turn|12\n' +
        '|faint|p2a: Charizard\n|win|Foul Play\n';
      const g2Log =
        '|player|p1|0 ERROR|\n|player|p2|Foul Play|\n|turn|14\n' +
        '|faint|p2a: Charizard\n|win|0 ERROR\n';

      archive.packTarEntries(
        [
          {
            name: '2026-11-30/gen9rand-0000001a.log',
            data: Buffer.from(g1Log, 'utf8'),
            mtimeSeconds: 1_764_500_060,
          },
          {
            name: '2026-11-30/gen9rand-0000001b.log',
            data: Buffer.from(g2Log, 'utf8'),
            mtimeSeconds: 1_764_500_120,
          },
        ],
        path.join(randLogsDir, '2026-11.tar.zst'),
        {preset: 'fast'}
      );
      archive.packTarEntries(
        [
          {
            name: '2026-12-01/gen9rand-0000002a.log',
            data: Buffer.from(g1Log, 'utf8'),
            mtimeSeconds: 1_764_600_060,
          },
        ],
        path.join(randLogsDir, '2026-12', '2026-12-01.tar.zst'),
        {preset: 'fast'}
      );
      await archive.mergeTarZst(
        [
          path.join(randLogsDir, '2026-11.tar.zst'),
          path.join(randLogsDir, '2026-12', '2026-12-01.tar.zst'),
        ],
        path.join(randLogsDir, 'gen9rand-logs.tar.zst'),
        {preset: 'fast'}
      );
      const todayDir = path.join(randLogsDir, '2026-12-07');
      fs.mkdirSync(todayDir, {recursive: true});
      fs.writeFileSync(path.join(todayDir, 'gen9rand-0000003a.log'), g1Log, 'utf8');

      const pubRand = path.join(publicDir, 'gen9rand');
      const privPools = path.join(publicDir, '.private', 'gen9rand');
      fs.mkdirSync(pubRand, {recursive: true});
      fs.mkdirSync(privPools, {recursive: true});
      fs.writeFileSync(path.join(pubRand, 'gen9rand-0000001a.log'), g1Log, 'utf8');
      fs.writeFileSync(path.join(privPools, 'gen9rand-0000001b.log'), g2Log, 'utf8');

      // Dry run does not mutate disk
      const dry = await runBackfill({
        arenaDbPath,
        vpsDbPath: vpsDbZstPath,
        logsDir,
        publicDir,
        preset: 'fast',
        dryRun: true,
        log: () => undefined,
      });
      expect(dry.entriesConverted).toBe(6);
      expect(dry.missingMetadata).toBe(0);
      expect(fs.existsSync(path.join(todayDir, 'gen9rand-0000003a.log'))).toBe(true);
      expect(fs.existsSync(path.join(todayDir, 'gen9rand-0000003a.log.json'))).toBe(false);

      // Real run converts archives, flat archive, loose logs, and public/private logs
      const res = await runBackfill({
        arenaDbPath,
        vpsDbPath: vpsDbZstPath,
        logsDir,
        publicDir,
        preset: 'fast',
        log: () => undefined,
      });
      expect(res.archivesRewritten).toBe(2);
      expect(res.flatArchivesRebuilt).toBe(1);
      expect(res.looseLogsConverted).toBe(1);
      expect(res.publicLogsConverted).toBe(2);
      expect(res.missingMetadata).toBe(0);

      // Verify flat archive entries & Game 1 vs Game 2 seat/team/rating/score semantics
      const flatEntries = archive.listTarZstEntries(
        path.join(randLogsDir, 'gen9rand-logs.tar.zst')
      );
      expect(flatEntries.map(e => e.name)).toEqual([
        '2026-11-30/gen9rand-0000001a.log.json',
        '2026-11-30/gen9rand-0000001b.log.json',
        '2026-12-01/gen9rand-0000002a.log.json',
      ]);
      const m1a = JSON.parse(flatEntries[0].data.toString('utf8')) as protocol.BattleLogJson;
      const m1b = JSON.parse(flatEntries[1].data.toString('utf8')) as protocol.BattleLogJson;

      expect(m1a.roomid).toBe('gen9rand-0000001a');
      expect(m1a.seed).toBe(seed1);
      expect(m1a.p1).toBe('Foul Play');
      expect(m1a.p2).toBe('0 ERROR');
      expect(m1a.winner).toBe('Foul Play');
      expect(m1a.turns).toBe(12);
      expect(m1a.endType).toBe('normal');
      expect(m1a.endReason).toBe('win');
      expect(m1a.score).toEqual([1, 0]);
      expect((m1a.p1team[0] as {species: string}).species).toBe('Pikachu');
      expect((m1a.p2team[0] as {species: string}).species).toBe('Charizard');
      expect(m1a.p1rating?.oldelo).toBeCloseTo(1500, 1);
      expect(m1a.inputLog).toBeUndefined();

      // Game 2 swaps players across seats while keeping T1 on p1 and T2 on p2
      expect(m1b.roomid).toBe('gen9rand-0000001b');
      expect(m1b.seed).toBe(seed1);
      expect(m1b.p1).toBe('0 ERROR');
      expect(m1b.p2).toBe('Foul Play');
      expect(m1b.winner).toBe('0 ERROR');
      expect(m1b.turns).toBe(14);
      expect(m1b.endType).toBe('forfeit');
      expect(m1b.endReason).toBe('timeout');
      expect(m1b.score).toEqual([1, 0]);
      expect((m1b.p1team[0] as {species: string}).species).toBe('Pikachu');
      expect((m1b.p2team[0] as {species: string}).species).toBe('Charizard');
      expect(m1b.inputLog).toBeUndefined();

      // Verify loose + public + private files were converted and legacy `.log` removed
      expect(fs.existsSync(path.join(todayDir, 'gen9rand-0000003a.log'))).toBe(false);
      expect(fs.existsSync(path.join(todayDir, 'gen9rand-0000003a.log.json'))).toBe(true);
      expect(fs.existsSync(path.join(pubRand, 'gen9rand-0000001a.log'))).toBe(false);
      expect(fs.existsSync(path.join(pubRand, 'gen9rand-0000001a.log.json'))).toBe(true);
      expect(fs.existsSync(path.join(privPools, 'gen9rand-0000001b.log'))).toBe(false);
      expect(fs.existsSync(path.join(privPools, 'gen9rand-0000001b.log.json'))).toBe(true);

      // Second run is idempotent
      const second = await runBackfill({
        arenaDbPath,
        vpsDbPath: vpsDbZstPath,
        logsDir,
        publicDir,
        preset: 'fast',
        log: () => undefined,
      });
      expect(second.entriesConverted).toBe(0);
      expect(second.archivesRewritten).toBe(0);
      expect(second.flatArchivesRebuilt).toBe(0);
      expect(second.looseLogsConverted).toBe(0);
      expect(second.publicLogsConverted).toBe(0);
      expect(second.entriesAlreadyJson).toBe(6);
    });

  test('runBackfill refuses modifying --logs-dir while a live match holds match.lock', async () => {
    const logsDir = path.join(tmpDir, 'locked-logs');
    fs.mkdirSync(logsDir, {recursive: true});
    const lockPath = path.join(tmpDir, 'match.lock');
    fs.writeFileSync(lockPath, `${process.pid}\n`);

    await expect(runBackfill({
      logsDir,
      matchLockPath: lockPath,
      log: () => undefined,
    })).rejects.toThrow(/match\.lock/);

    // Dry-run is allowed even while match.lock is active
    const dry = await runBackfill({
      logsDir,
      dryRun: true,
      matchLockPath: lockPath,
      log: () => undefined,
    });
    expect(dry.entriesConverted).toBe(0);
  });

  test('runBackfill preserves file permissions during conversion', async () => {
    const logsDir = path.join(tmpDir, 'mode-logs');
    const ladderDir = path.join(logsDir, 'gen9rand');
    const dayDir = path.join(ladderDir, '2026-12-07');
    fs.mkdirSync(dayDir, {recursive: true});

    const loosePath = path.join(dayDir, 'gen9rand-0000009a.log');
    fs.writeFileSync(loosePath, '|player|p1|Alpha|\n|player|p2|Beta|\n|win|Alpha\n', {mode: 0o600});
    fs.chmodSync(loosePath, 0o600);

    const monthArchive = path.join(ladderDir, '2026-11.tar.zst');
    archive.packTarEntries(
      [{
        name: '2026-11-30/gen9rand-0000008a.log',
        data: Buffer.from('|player|p1|Alpha|\n|player|p2|Beta|\n|win|Alpha\n', 'utf8'),
        mtimeSeconds: 1700000000,
      }],
      monthArchive,
      {preset: 'fast'}
    );
    fs.chmodSync(monthArchive, 0o600);

    await runBackfill({
      logsDir,
      preset: 'fast',
      matchLockPath: path.join(tmpDir, 'no-match.lock'),
      log: () => undefined,
    });

    expect(fs.statSync(`${loosePath}.json`).mode & 0o777).toBe(0o600);
    expect(fs.statSync(monthArchive).mode & 0o777).toBe(0o600);
  });

  test('computeBattleScoreFromLog infers team sizes from |teamsize| lines when passed 0', () => {
    const score = protocol.computeBattleScoreFromLog(
      [
        '|teamsize|p1|6',
        '|teamsize|p2|6',
        '|faint|p1a: Pika',
        '|faint|p2a: Zard',
        '|faint|p2a: Mew',
      ],
      0,
      0
    );
    expect(score).toEqual([5, 4]);
  });

  test('transformTarZst streams PAX-headered entries without corrupting unchanged members',
    async () => {
      const archivePath = path.join(tmpDir, 'pax-stream.tar.zst');
      // Build a tar stream containing a PAX extended header (`typeFlag = 'x'`) overriding `path`
      // followed by a regular file entry and a second already-JSON entry.
      const paxRecordText = '2026-11-30/gen9rand-0000010a.log';
      const paxLine = `path=${paxRecordText}\n`;
      const paxLen = paxLine.length + String(paxLine.length + 3).length + 1;
      const paxPayload = Buffer.from(`${paxLen} ${paxLine}`, 'utf8');
      const encodeRawHdr = (name: string, size: number, typeFlag: string): Buffer => {
        const hdr = Buffer.alloc(512);
        hdr.write(name, 0, Math.min(100, name.length), 'utf8');
        hdr.write('0000644\0', 100, 8, 'ascii');
        hdr.write('0000000\0', 108, 8, 'ascii');
        hdr.write('0000000\0', 116, 8, 'ascii');
        hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
        hdr.write(`${(1700000000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
        hdr.fill(0x20, 148, 156);
        hdr[156] = typeFlag.charCodeAt(0);
        hdr.write('ustar\0', 257, 6, 'ascii');
        hdr.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += hdr[i];
        hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
        return hdr;
      };
      const pad512 = (buf: Buffer) => {
        const rem = buf.length % 512;
        return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
      };
      const legacyBody = Buffer.from('|player|p1|Alpha|\n|player|p2|Beta|\n|win|Alpha\n', 'utf8');
      const keepBody = Buffer.from('{"log":["|win|Keep"]}\n', 'utf8');
      const tarBuf = Buffer.concat([
        encodeRawHdr('PaxHeaders/file', paxPayload.length, 'x'),
        pad512(paxPayload),
        encodeRawHdr('truncated-name', legacyBody.length, '0'),
        pad512(legacyBody),
        encodeRawHdr('2026-11-30/gen9rand-0000011a.log.json', keepBody.length, '0'),
        pad512(keepBody),
        Buffer.alloc(1024),
      ]);
      fs.writeFileSync(archivePath, zlib.zstdCompressSync(tarBuf));

      const changed = await archive.transformTarZst(
        archivePath,
        entry => {
          if (!entry.name.endsWith('.log')) return undefined;
          return {
            name: `${entry.name}.json`,
            data: Buffer.from(`{"roomid":"${entry.name}"}\n`, 'utf8'),
            mtimeSeconds: entry.mtimeSeconds,
          };
        },
        {preset: 'fast'}
      );
      expect(changed).toBe(true);
      const out = archive.listTarZstEntries(archivePath);
      expect(out.map(e => e.name)).toEqual([
        '2026-11-30/gen9rand-0000010a.log.json',
        '2026-11-30/gen9rand-0000011a.log.json',
      ]);
      expect(out[1].data.toString('utf8')).toBe('{"log":["|win|Keep"]}\n');
    });
});
