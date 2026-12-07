import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as arbiter from '../arena/arbiter';
import * as protocol from '../server/protocol';
import * as sim from '../server/sim';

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

describe('PS .log.json battle logs and inputLog replay', () => {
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
});
