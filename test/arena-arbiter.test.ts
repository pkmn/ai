import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {Teams} from '@pkmn/sim';

import * as arbiter from '../arena/arbiter';
import * as coordinator from '../arena/coordinator';
import * as engine from '../arena/engine';
import * as tournament from '../arena/tournament';
import * as serverArena from '../server/arena';
import * as sim from '../server/sim';

import {
  OU_TEAM_ONE,
  TEAM_ONE,
  TEAM_TWO,
  getArenaTestBins,
} from './arena-helpers';
import {silenceConsole} from './setup';

describe('TimeSlicedArenaGame', () => {
  let tmpDir: string;
  let defaultAgentScript: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-arb-'));
    ({defaultAgentScript} = getArenaTestBins({relay: false}));
  }, 30_000);

  afterAll(async () => {
    await sim.closeAllWorkers();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('runs sequential @pkmn/sim battles with chat elision plus smoke stop', async () => {
    const heartbeats: arbiter.TurnHeartbeatInfo[] = [];
    const game = new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
      onTurn: info => {
        heartbeats.push(info);
      },
    });

    const result = await game.run();
    expect(result.endReason).toBe('smoke-complete');
    expect(result.turns).toBe(2);
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(result.omniscientLog).not.toContain('hello from agent');
    expect(result.omniscientLog).toContain('|player|p1|Agent A|');
    expect(result.omniscientLog).toContain('|player|p2|Agent B|');
  });

  test('sends |utm| on stdin for Random Battle formats', async () => {
    const p1UtmLog = path.join(tmpDir, 'arbiter-rand-utm-p1.log');
    const p2UtmLog = path.join(tmpDir, 'arbiter-rand-utm-p2.log');
    const probeScript = path.join(tmpDir, 'arbiter-rand-probe.js');
    fs.writeFileSync(p1UtmLog, '');
    fs.writeFileSync(p2UtmLog, '');
    fs.writeFileSync(
      probeScript,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const readline = require("readline");',
        'const logPath = process.argv[2];',
        'process.stdout.write("/ready\\n");',
        'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
        'rl.on("line", line => {',
        '  if (line.startsWith("|utm|")) {',
        '    fs.appendFileSync(logPath, line + "\\n");',
        '    return;',
        '  }',
        '  if (!line.startsWith("|request|")) return;',
        '  const raw = line.slice(9).trim();',
        '  if (!raw || raw === "null") return;',
        '  const req = JSON.parse(raw);',
        '  if (req.wait) return;',
        '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "default\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );

    const pair = await sim.sampleRandomPair('gen9randombattle', '1,2,3,4', '5,6,7,8');
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9randombattle',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [probeScript, p1UtmLog]},
        teamPacked: pair.t1Packed,
      },
      p2: {
        spec: {mode: 'native', target: process.execPath, args: [probeScript, p2UtmLog]},
        teamPacked: pair.t2Packed,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();

    expect(res.endReason).toBe('smoke-complete');
    expect(fs.readFileSync(p1UtmLog, 'utf8')).toBe(`|utm|${pair.t1Packed}\n`);
    expect(fs.readFileSync(p2UtmLog, 'utf8')).toBe(`|utm|${pair.t2Packed}\n`);
  });

  test('neutralizes embedded carriage returns in agent stdout lines', async () => {
    const crInjectScript = path.join(tmpDir, 'cr-inject-agent.js');
    fs.writeFileSync(
      crInjectScript,
      [
        '#!/usr/bin/env node',
        'const readline = require("readline");',
        'process.stdout.write("/ready\\n");',
        'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
        'rl.on("line", line => {',
        '  if (!line.startsWith("|request|")) return;',
        '  const raw = line.slice(9).trim();',
        '  if (!raw || raw === "null") return;',
        '  const req = JSON.parse(raw);',
        '  if (req.wait) return;',
        '  process.stdout.write("hi\\r|win|Agent A\\n");',
        '  process.stdout.write("hi\\r|error|[Invalid choice] fake\\n");',
        '  process.stdout.write("move 1\\r|win|Agent A\\n");',
        '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "default\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [crInjectScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(res.winner).toBe('tie');
  });

  test('forfeits agents after 3 consecutive invalid choices promptly without stalling opponent',
    async () => {
      const threeStrikesScript = path.join(tmpDir, 'three-strikes-fast.js');
      const hangingOpponentScript = path.join(tmpDir, 'hanging-opponent.js');
      fs.writeFileSync(
        threeStrikesScript,
        [
          '#!/usr/bin/env node',
          'const readline = require("readline");',
          'process.stdout.write("/ready\\n");',
          'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const raw = line.slice(9).trim();',
          '  if (!raw || raw === "null") return;',
          '  const req = JSON.parse(raw);',
          '  if (req.wait) return;',
          '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "move 9\\n");',
          '});',
        ].join('\n'),
        {mode: 0o755}
      );
      fs.writeFileSync(
        hangingOpponentScript,
        [
          '#!/usr/bin/env node',
          'const readline = require("readline");',
          'process.stdout.write("/ready\\n");',
          'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const raw = line.slice(9).trim();',
          '  if (!raw || raw === "null") return;',
          '  const req = JSON.parse(raw);',
          '  if (req.teamPreview) process.stdout.write("/team 123456\\n");',
          '});',
        ].join('\n'),
        {mode: 0o755}
      );
      const started = Date.now();
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9customgame',
        seed: '1,2,3,4',
        // Turn 1 is wave 2 (`requestCount = 2`), so p2 acts first and triggers strike #3
        // before p1's hanging turn would otherwise stall for 15s.
        p1: {
          spec: {mode: 'native', target: process.execPath, args: [hangingOpponentScript]},
          teamPacked: TEAM_ONE,
        },
        p2: {
          spec: {mode: 'native', target: process.execPath, args: [threeStrikesScript]},
          teamPacked: TEAM_TWO,
        },
        timers: {startingBankSeconds: 15, maxTurnSeconds: 15},
        devMode: true,
      }).run();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(res.winner).toBe('p1');
      expect(res.endReason).toBe('invalid-choice');
      expect(res.omniscientLog).toContain('|win|Agent A');
      expect(res.omniscientLog).not.toMatch(/\n\|tie(?:\n|$)/);
    });

  test('forfeits crashing agents immediately with crash', async () => {
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: defaultAgentScript, args: ['--crash']},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      devMode: true,
    }).run();
    expect(res.winner).toBe('p2');
    expect(res.endReason).toBe('crash');
  });

  test('ignores undo choices without deadlocking the battle loop', async () => {
    const undoAgentScript = path.join(tmpDir, 'undo-agent.js');
    fs.writeFileSync(
      undoAgentScript,
      [
        '#!/usr/bin/env node',
        'const readline = require("readline");',
        'process.stdout.write("/ready\\n");',
        'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
        'rl.on("line", line => {',
        '  if (!line.startsWith("|request|")) return;',
        '  const raw = line.slice(9).trim();',
        '  if (!raw || raw === "null") return;',
        '  const req = JSON.parse(raw);',
        '  if (req.wait) return;',
        '  process.stdout.write("undo\\n/undo\\n/choose undo\\n");',
        '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "default\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [undoAgentScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
  });

  test('sampleRandomPair generates distinct 6-Pokémon Gen 9 Random Battle teams', async () => {
    const randTeams = await sim.sampleRandomPair('gen9randombattle', '1,2,3,4', '5,6,7,8');
    expect(Teams.unpack(randTeams.t1Packed)).toHaveLength(6);
    expect(Teams.unpack(randTeams.t2Packed)).toHaveLength(6);
    expect(randTeams.t1Packed).not.toBe(randTeams.t2Packed);
  });

  test('runs VGC ladder games under Closed Team Sheets by default', async () => {
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9championsvgc2026regmc',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(res.omniscientLog).toContain('|gametype|doubles');
    expect(res.omniscientLog).toContain('|teampreview|4');
    expect(res.omniscientLog).not.toContain('|showteam|');
  });

  test('reveals |showteam| when Open Team Sheets custom rule is enabled', async () => {
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9championsvgc2026regmc@@@Open Team Sheets',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(res.omniscientLog).toContain('|showteam|p1|');
    expect(res.omniscientLog).toContain('|showteam|p2|');
  });

  test('withholds extra bank increments when retrying invalid choices', async () => {
    const invalidRetryScript = path.join(tmpDir, 'invalid-retry-agent.js');
    fs.writeFileSync(
      invalidRetryScript,
      [
        '#!/usr/bin/env node',
        'const readline = require("readline");',
        'process.stdout.write("/ready\\n");',
        'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
        'let badCount = 0;',
        'let sawInactive = false;',
        'rl.on("line", line => {',
        '  if (line.startsWith("|inactive|Time left:")) sawInactive = true;',
        '  if (!line.startsWith("|request|")) return;',
        '  const raw = line.slice(9).trim();',
        '  if (!raw || raw === "null") return;',
        '  const req = JSON.parse(raw);',
        '  if (req.wait) return;',
        '  if (!req.teamPreview && badCount < 2) {',
        '    badCount++;',
        '    process.stdout.write("move 9\\n");',
        '    return;',
        '  }',
        '  if (!sawInactive && !req.teamPreview) process.exit(2);',
        '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "default\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [invalidRetryScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      timers: {startingBankSeconds: 100, maxTurnSeconds: 150},
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(res.p1.bankSeconds).toBeLessThanOrEqual(res.p2.bankSeconds);
  });

  test('forfeits agents writing over 64 KiB without a newline', async () => {
    const floodScript = path.join(tmpDir, 'flood-agent.js');
    fs.writeFileSync(
      floodScript,
      '#!/usr/bin/env node\nprocess.stdout.write("A".repeat(100000));\n',
      {mode: 0o755}
    );
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [floodScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      devMode: true,
    }).run();
    expect(res.winner).toBe('p2');
    expect(res.endReason).toBe('crash');
  });

  test('decays non-VGC turn increments after Turn 100 or Turn 200', () => {
    const lastRewarded = {p1: 100, p2: 100};
    const player: arbiter.PlayerClockState = {
      slot: 'p1',
      bankMillis: 50_000,
      hasTakenFirstDecision: true,
      retryingInvalidChoice: false,
    };
    const baseTimers = {
      maxTurnMillis: 150_000,
      fullTurnIncrementMillis: 10_000,
      midTurnIncrementMillis: 5_000,
    };

    const step101 = arbiter.beginTurnClockStep(player, 101, lastRewarded, {
      ...baseTimers,
      accelerate: true,
      requestCount: 202,
    });
    expect(step101.incrementMillis).toBe(5_000);
    expect(player.bankMillis).toBe(55_000);

    lastRewarded.p1 = 200;
    const step201Zero = arbiter.beginTurnClockStep(player, 201, lastRewarded, {
      ...baseTimers,
      accelerate: true,
      requestCount: 402,
    });
    expect(step201Zero.incrementMillis).toBe(0);
    expect(player.bankMillis).toBe(55_000);

    const step202Five = arbiter.beginTurnClockStep(player, 202, lastRewarded, {
      ...baseTimers,
      accelerate: true,
      requestCount: 404,
    });
    expect(step202Five.incrementMillis).toBe(5_000);
    expect(player.bankMillis).toBe(60_000);

    const vgcStep = arbiter.beginTurnClockStep(player, 203, lastRewarded, {
      ...baseTimers,
      fullTurnIncrementMillis: 15_000,
      accelerate: false,
      requestCount: 406,
    });
    expect(vgcStep.incrementMillis).toBe(15_000);
    expect(player.bankMillis).toBe(75_000);
  });

  test('grants mid-turn switch increments only when a single side acts', () => {
    const lastRewarded = {p1: 5, p2: 5};
    const player: arbiter.PlayerClockState = {
      slot: 'p1',
      bankMillis: 50_000,
      hasTakenFirstDecision: true,
      retryingInvalidChoice: false,
    };
    const timers = {
      maxTurnMillis: 150_000,
      fullTurnIncrementMillis: 10_000,
      midTurnIncrementMillis: 5_000,
    };

    const bothSwitch = arbiter.beginTurnClockStep(player, 5, lastRewarded, {
      ...timers,
      activeSidesCount: 2,
    });
    expect(bothSwitch.incrementMillis).toBe(0);
    expect(player.bankMillis).toBe(50_000);

    const singleSwitch = arbiter.beginTurnClockStep(player, 5, lastRewarded, {
      ...timers,
      activeSidesCount: 1,
    });
    expect(singleSwitch.incrementMillis).toBe(5_000);
    expect(player.bankMillis).toBe(55_000);
  });

  test('resolves VGC Timer ruleset from @pkmn/sim format tables', async () => {
    const settings = await sim.getTimerSettings('gen9championsvgc2026regmc@@@!Open Team Sheets');
    expect(settings).toEqual({
      startingSeconds: 420,
      graceSeconds: 90,
      addPerTurnSeconds: 0,
      midTurnIncrementSeconds: 0,
      maxPerTurnSeconds: 55,
      maxFirstTurnSeconds: 90,
      timeoutAutoChoose: true,
      accelerate: false,
    });
  });

  test('resolves standard Singles timer settings from @pkmn/sim format tables', async () => {
    const settings = await sim.getTimerSettings('gen9ou');
    expect(settings).toEqual({
      startingSeconds: 150,
      graceSeconds: 60,
      addPerTurnSeconds: 10,
      midTurnIncrementSeconds: 5,
      maxPerTurnSeconds: 150,
      maxFirstTurnSeconds: 150,
      timeoutAutoChoose: false,
      accelerate: true,
    });
  });

  test('resolves standard Doubles timer settings from @pkmn/sim format tables', async () => {
    const settings = await sim.getTimerSettings('gen9doublesou');
    expect(settings).toEqual({
      startingSeconds: 150,
      graceSeconds: 60,
      addPerTurnSeconds: 25,
      midTurnIncrementSeconds: 5,
      maxPerTurnSeconds: 150,
      maxFirstTurnSeconds: 150,
      timeoutAutoChoose: false,
      accelerate: true,
    });
  });

  test('applies initial grace before draining total bank on first turn', () => {
    const timers = arbiter.resolveClockTimers(
      serverArena.timerSettingsForFormat('gen9championsvgc2026regmc')
    );
    const lastRewarded = {p1: -1, p2: -1};
    const player: arbiter.PlayerClockState = {
      slot: 'p1',
      bankMillis: timers.startingBankMillis + timers.graceMillis,
      hasTakenFirstDecision: false,
      retryingInvalidChoice: false,
    };

    const preview = arbiter.beginTurnClockStep(player, 0, lastRewarded, timers);
    expect(preview.turnAllowanceMillis).toBe(90_000);
    expect(preview.inactiveLine).toBe(
      '|inactive|Time left: 90.0 sec this turn | 420.0 sec total | 90.0 sec grace\n'
    );

    player.bankMillis -= 40_000;
    const turn1 = arbiter.beginTurnClockStep(player, 1, lastRewarded, timers);
    expect(player.bankMillis).toBe(420_000);
    expect(turn1.turnAllowanceMillis).toBe(55_000);
    expect(turn1.inactiveLine).toBe(
      '|inactive|Time left: 55.0 sec this turn | 420.0 sec total | 0.0 sec grace\n'
    );
  });

  test('preserves remaining turn budget across invalid choice retries', () => {
    const timers = arbiter.resolveClockTimers(
      serverArena.timerSettingsForFormat('gen9championsvgc2026regmc')
    );
    const lastRewarded = {p1: -1, p2: -1};
    const player: arbiter.PlayerClockState = {
      slot: 'p1',
      bankMillis: timers.startingBankMillis + timers.graceMillis,
      hasTakenFirstDecision: false,
      retryingInvalidChoice: false,
    };

    const first = arbiter.beginTurnClockStep(player, 0, lastRewarded, timers);
    expect(first.turnAllowanceMillis).toBe(90_000);

    player.bankMillis -= 20_000;
    player.turnRemainingMillis = (player.turnRemainingMillis ?? 0) - 20_000;
    player.retryingInvalidChoice = true;

    const retry = arbiter.beginTurnClockStep(player, 0, lastRewarded, timers);
    expect(retry.turnAllowanceMillis).toBe(70_000);
    expect(retry.inactiveLine).toBe(
      '|inactive|Time left: 70.0 sec this turn | 420.0 sec total | 70.0 sec grace\n'
    );
  });

  test('auto-chooses default on VGC turn timeout while total bank remains', async () => {
    const stallPreviewScript = path.join(tmpDir, 'vgc-stall-preview-agent.js');
    fs.writeFileSync(
      stallPreviewScript,
      [
        '#!/usr/bin/env node',
        'const readline = require("readline");',
        'process.stdout.write("/ready\\n");',
        'const rl = readline.createInterface({input: process.stdin});',
        'rl.on("line", line => {',
        '  if (!line.startsWith("|request|")) return;',
        '  const req = JSON.parse(line.slice("|request|".length));',
        '  if (req.wait || req.teamPreview) return;',
        '  process.stdout.write("default\\n");',
        '});',
      ].join('\n'),
      {mode: 0o755}
    );

    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9championsvgc2026regmc',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [stallPreviewScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      timers: {startingBankSeconds: 2, maxTurnSeconds: 0.15},
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(res.turns).toBeGreaterThanOrEqual(2);
  });

  test('forfeits VGC game on timeout when total bank reaches zero', async () => {
    const stallAllScript = path.join(tmpDir, 'vgc-stall-all-agent.js');
    fs.writeFileSync(
      stallAllScript,
      [
        '#!/usr/bin/env node',
        'process.stdout.write("/ready\\n");',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      {mode: 0o755}
    );

    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9championsvgc2026regmc',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [stallAllScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      timers: {startingBankSeconds: 0.15, maxTurnSeconds: 0.15},
      devMode: true,
    }).run();
    expect(res.winner).toBe('p2');
    expect(res.endReason).toBe('timeout');
    expect(res.p1.bankSeconds).toBe(0);
  });

  test('alternates first CPU slice across waves', async () => {
    const heartbeats: arbiter.TurnHeartbeatInfo[] = [];
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      smokeStopAfterTurn: 1,
      devMode: true,
      onTurn: info => {
        heartbeats.push(info);
      },
    }).run();
    expect(res.endReason).toBe('smoke-complete');
    expect(heartbeats.slice(0, 2).map(h => h.phase)).toEqual(['init', 'init']);
    expect(heartbeats.filter(h => h.phase !== 'init').slice(0, 4).map(h => h.activeSlot))
      .toEqual(['p1', 'p2', 'p2', 'p1']);
    expect(heartbeats[0].p1.ram).toBe(64);
    expect(res.p1.peakRam).toBe(64);
  });

  test('forfeits agent that fails to send /ready within grace period', async () => {
    const slowReadyScript = path.join(tmpDir, 'slow-ready-agent.js');
    fs.writeFileSync(
      slowReadyScript,
      '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n',
      {mode: 0o755}
    );
    const heartbeats: arbiter.TurnHeartbeatInfo[] = [];
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {
        spec: {mode: 'native', target: process.execPath, args: [slowReadyScript]},
        teamPacked: TEAM_ONE,
      },
      p2: {
        spec: {mode: 'native', target: defaultAgentScript},
        teamPacked: TEAM_TWO,
      },
      timers: {readyGraceSeconds: 0.1},
      devMode: true,
      onTurn: info => {
        heartbeats.push(info);
      },
    }).run();
    expect(res.winner).toBe('p2');
    expect(res.endReason).toBe('timeout');
    expect(res.turns).toBe(0);
    expect(heartbeats[0].phase).toBe('init');
    expect(heartbeats[0].activeSlot).toBe('p1');
    expect(sim.getActiveBattleCount()).toBe(0);
  });

  test('records teamPreviewMillis separately from initMillis on team-preview formats',
    async () => {
      const timedScript = path.join(tmpDir, 'timed-telemetry-agent.js');
      const utmOrderLog = path.join(tmpDir, 'utm-order.log');
      fs.writeFileSync(utmOrderLog, '');
      fs.writeFileSync(
        timedScript,
        [
          '#!/usr/bin/env node',
          'const fs = require("fs");',
          'const readline = require("readline");',
          'let readySent = false;',
          'const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});',
          'rl.on("line", line => {',
          '  if (line.startsWith("|utm|")) {',
          '    const tag = readySent ? "after\\n" : "before\\n";',
          `    fs.appendFileSync(${JSON.stringify(utmOrderLog)}, tag);`,
          '    return;',
          '  }',
          '  if (!line.startsWith("|request|")) return;',
          '  const raw = line.slice(9).trim();',
          '  if (!raw || raw === "null") return;',
          '  const req = JSON.parse(raw);',
          '  if (req.wait) return;',
          '  if (req.teamPreview) {',
          '    setTimeout(() => process.stdout.write("/team 123456\\n"), 40);',
          '  } else {',
          '    process.stdout.write("default\\n");',
          '  }',
          '});',
          'setTimeout(() => { readySent = true; process.stdout.write("/ready\\n"); }, 35);',
        ].join('\n'),
        {mode: 0o755}
      );

      const ouRes = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        seed: '1,2,3,4',
        p1: {
          spec: {mode: 'native', target: process.execPath, args: [timedScript]},
          teamPacked: OU_TEAM_ONE,
        },
        p2: {
          spec: {mode: 'native', target: defaultAgentScript},
          teamPacked: OU_TEAM_ONE,
        },
        smokeStopAfterTurn: 1,
        devMode: true,
      }).run();
      expect(ouRes.endReason).toBe('smoke-complete');
      expect(fs.readFileSync(utmOrderLog, 'utf8').trim()).toBe('after');
      expect(ouRes.p1.initMillis).toBeGreaterThanOrEqual(25);
      expect(ouRes.p1.teamPreviewMillis).toBeGreaterThanOrEqual(30);
      expect(ouRes.p1.meanTurnMillis).toBeLessThan(30);
    });

  test('omits teamPreviewMillis on formats without team preview', async () => {
    const noTpRes = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9randombattle',
      seed: '1,2,3,4',
      p1: {spec: {mode: 'native', target: defaultAgentScript}},
      p2: {spec: {mode: 'native', target: defaultAgentScript}},
      smokeStopAfterTurn: 1,
      devMode: true,
    }).run();
    expect(noTpRes.p1.initMillis).toBeGreaterThan(0);
    expect(noTpRes.p1.teamPreviewMillis).toBeUndefined();
    expect(noTpRes.p1.meanTurnMillis).toBeGreaterThan(0);
  });

  test('inspectPlayerProtocolChunk exempts Unavailable choice from strike counter', () => {
    const state: arbiter.ProtocolStrikeState = {
      retryingInvalidChoice: false,
      invalidStrikes: 0,
      lastRequestJson: '{"active":[{"moves":[{"id":"tackle"}]}]}',
    };
    for (let i = 0; i < 4; i++) {
      const res = arbiter.inspectPlayerProtocolChunk(
        '|error|[Unavailable choice] Can\'t switch: The active Pokémon is trapped',
        state,
        false
      );
      expect(res.forfeitedInvalidChoice).toBe(false);
      expect(res.resendLastRequest).toBe(false);
      expect(state.invalidStrikes).toBe(0);
      expect(state.retryingInvalidChoice).toBe(true);
    }
  });

  test('formatChoiceCommand preserves default or auto keywords on team preview', () => {
    expect(arbiter.formatChoiceCommand('default', true)).toBe('default');
    expect(arbiter.formatChoiceCommand('auto', true)).toBe('auto');
    expect(arbiter.formatChoiceCommand('1234', true)).toBe('team 1234');
    expect(arbiter.formatChoiceCommand('team 1234', true)).toBe('team 1234');
  });

  test('rewriteBlindPlayerNames substitutes display names in a single pass', () => {
    const raw = '|player|p1|Agent A|101|\n|player|p2|Agent B|102|\n|win|Agent A';
    const out = arbiter.rewriteBlindPlayerNames(raw, 'Agent B', 'Rival');
    expect(out).toBe('|player|p1|Agent B|101|\n|player|p2|Rival|102|\n|win|Agent B');
  });

  test('parsePrngSeed accepts 256-bit sodium seeds alongside legacy 4-uint16 seeds', () => {
    const hex = 'a1'.repeat(32);
    const parsed = coordinator.parsePrngSeed(`sodium,${hex.toUpperCase()}`);
    expect(parsed).toBe(`sodium,${hex}`);
    const derived = tournament.deriveGameSeed(parsed, 2);
    expect(String(derived)).toMatch(/^sodium,[0-9a-f]{64}$/);
    expect(derived).not.toBe(parsed);
    expect(coordinator.parsePrngSeed('1, 2, 3, 4')).toBe('1,2,3,4');
  });

  test('InfoCoalescer throttles live updates to 1 Hz while collapsing turn snapshots', async () => {
    let nowMillis = 10_000;
    const broadcasts: Array<{slot: engine.PlayerSlot; win?: number; nodes?: number}> = [];
    let resolveDelayed!: () => void;
    const delayedBroadcast = new Promise<void>(resolve => {
      resolveDelayed = resolve;
    });
    const coalescer = new engine.InfoCoalescer({
      intervalMillis: 20,
      now: () => nowMillis,
      onBroadcast: (slot, info) => {
        broadcasts.push({slot, win: info.win, nodes: info.nodes});
        if (broadcasts.length >= 2) resolveDelayed();
      },
    });

    const interceptP1 = engine.createInfoLineInterceptor('p1', coalescer);
    expect(interceptP1('move 1')).toBe(false);
    expect(interceptP1('/info {"policy":{"move 1":1}}')).toBe(true);
    expect(broadcasts).toEqual([]);

    expect(interceptP1('/info {"win":0.52,"nodes":1000}')).toBe(true);
    expect(broadcasts).toEqual([{slot: 'p1', win: 0.52, nodes: 1000}]);

    nowMillis += 10;
    expect(interceptP1('/info {"win":0.58,"nodes":2500}')).toBe(true);
    expect(interceptP1('/info {"win":0.64,"nodes":5000,"policy":{"move 1":0.9}}')).toBe(true);
    expect(broadcasts).toHaveLength(1);

    nowMillis += 25;
    await delayedBroadcast;
    expect(broadcasts).toEqual([
      {slot: 'p1', win: 0.52, nodes: 1000},
      {slot: 'p1', win: 0.64, nodes: 5000},
    ]);

    const committed = coalescer.commitTurn('p1', 1);
    expect(committed).toEqual({win: 0.64, nodes: 5000});
    expect(coalescer.getWinHistory()).toEqual([{turn: 1, p1: 0.64, p1Nodes: 5000}]);

    nowMillis += 100;
    expect(interceptP1('/info {"win":0.61,"depth":6,"seldepth":14}')).toBe(true);
    expect(coalescer.commitTurn('p1', 1)).toEqual({win: 0.61, depth: 6, seldepth: 14});
    expect(coalescer.getCommittedByTurn().get(1)?.p1).toEqual({
      win: 0.61,
      depth: 6,
      seldepth: 14,
    });

    coalescer.reset();
    expect(coalescer.getLive('p1')).toBeUndefined();
    expect(coalescer.getWinHistory()).toEqual([]);
    coalescer.dispose();
  });

  test('TimeSlicedArenaGame collapses /info per turn when recordAiLogs is enabled', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-info-arbiter-'));
    try {
      const p1Script = path.join(dir, 'p1-info.js');
      const p2Script = path.join(dir, 'p2-silent.js');
      fs.writeFileSync(
        p1Script,
        [
          'const rl = require("readline").createInterface({input: process.stdin});',
          'let step = 0;',
          'process.stdout.write("/ready\\n");',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const req = JSON.parse(line.slice(9));',
          '  if (req.wait) return;',
          '  step++;',
          '  const w1 = Math.min(0.9, 0.5 + step * 0.05);',
          '  const w2 = Math.min(0.95, w1 + 0.02);',
          '  process.stdout.write("/info " + ' +
            'JSON.stringify({win: w1, depth: 4, nodes: 500}) + "\\n");',
          '  process.stdout.write("/info " + JSON.stringify({win: w2, depth: 6, seldepth: 12, ' +
            'nodes: 2000, nps: 10000, policy: {default: 1}}) + "\\n");',
          '  process.stdout.write("default\\n");',
          '});',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        p2Script,
        [
          'const rl = require("readline").createInterface({input: process.stdin});',
          'process.stdout.write("/ready\\n");',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const req = JSON.parse(line.slice(9));',
          '  if (req.wait) return;',
          '  process.stdout.write("default\\n");',
          '});',
        ].join('\n'),
        'utf8'
      );

      const commonOpts = {
        format: 'gen9randombattle',
        seed: '1,2,3,4' as const,
        p1: {spec: {mode: 'native' as const, target: process.execPath, args: [p1Script]}},
        p2: {spec: {mode: 'native' as const, target: process.execPath, args: [p2Script]}},
        smokeStopAfterTurn: 2,
        devMode: true,
      };

      const recorded = await new arbiter.TimeSlicedArenaGame({
        ...commonOpts,
        recordAiLogs: true,
        liveInfo: true,
      }).run();
      const aiLines = recorded.omniscientLog.split('\n').filter(l => l.startsWith('|ai|'));
      expect(aiLines.length).toBeGreaterThanOrEqual(4);
      const p1AiLines = aiLines.filter(l => l.startsWith('|ai|p1|'));
      const p2AiLines = aiLines.filter(l => l.startsWith('|ai|p2|'));
      expect(p1AiLines.length).toBeGreaterThanOrEqual(2);
      expect(p2AiLines.length).toBeGreaterThanOrEqual(2);
      expect(p1AiLines.some(l => l.includes('"depth":4'))).toBe(false);
      expect(p1AiLines.some(l => l.includes('policy'))).toBe(false);
      expect(p1AiLines[0]).toContain('"depth":6,"seldepth":12,"nodes":2000,"nps":10000');
      expect(p1AiLines[0]).toContain('"wall":');
      expect(p1AiLines[0]).toContain('"ram":');
      // Silent p2 still records host timing/RAM on |ai|p2| without any /info fields.
      expect(p2AiLines[0]).toContain('"wall":');
      expect(p2AiLines[0]).not.toContain('"win":');
      expect(recorded.p1.info?.depth).toBe(6);
      expect(recorded.p2.info).toBeUndefined();
      expect(recorded.p1.infoCompliance?.decisions).toBeGreaterThanOrEqual(2);
      expect(engine.classifyInfoStatus(recorded.p1.infoCompliance!)).toBe('full');
      expect(engine.classifyInfoStatus(recorded.p2.infoCompliance!)).toBe('none');
      expect(
        engine.classifyInfoStatus(
          engine.mergeInfoCompliance(recorded.p1.infoCompliance, recorded.p2.infoCompliance)
        )
      ).toBe('none');
      expect(recorded.winHistory?.length).toBeGreaterThanOrEqual(2);

      const stripped = await new arbiter.TimeSlicedArenaGame({
        ...commonOpts,
        recordAiLogs: false,
        liveInfo: false,
      }).run();
      expect(stripped.omniscientLog).not.toContain('|ai|');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('countLegalChoices distinguishes forced single-choice turns', () => {
    expect(arbiter.countLegalChoices({teamPreview: true})).toBeUndefined();
    expect(
      arbiter.countLegalChoices({
        active: [{moves: [{disabled: false}, {disabled: true}], trapped: true}],
        side: {
          pokemon: [
            {active: true, condition: '100/100'},
            {active: false, condition: '100/100'},
          ],
        },
      })
    ).toBe(1);
    expect(
      arbiter.countLegalChoices({
        forceSwitch: [true],
        side: {
          pokemon: [
            {active: true, condition: '0 fnt'},
            {active: false, condition: '80/100'},
            {active: false, condition: '0 fnt'},
          ],
        },
      })
    ).toBe(1);
    expect(
      arbiter.countLegalChoices({
        active: [{moves: [{disabled: false}, {disabled: false}, {disabled: false}]}],
        side: {
          pokemon: [
            {active: true, condition: '100/100'},
            {active: false, condition: '100/100'},
            {active: false, condition: '50/100'},
          ],
        },
      })
    ).toBe(5);
  });

  test('countLegalChoices counts bench switches when only maybeTrapped is set', () => {
    expect(
      arbiter.countLegalChoices({
        active: [{moves: [{disabled: false}, {disabled: true}], maybeTrapped: true}],
        side: {
          pokemon: [
            {active: true, condition: '100/100'},
            {active: false, condition: '100/100'},
            {active: false, condition: '50/100'},
          ],
        },
      })
    ).toBe(3);
  });

  test('countLegalChoices counts gimmick move variants when single move is available', () => {
    expect(
      arbiter.countLegalChoices({
        active: [{moves: [{disabled: false}], trapped: true, canTerastallize: 'Steel'}],
        side: {
          pokemon: [{active: true, condition: '100/100'}],
        },
      })
    ).toBe(2);
    expect(
      arbiter.countLegalChoices({
        active: [{moves: [{disabled: false}], trapped: true, canMegaEvo: true}],
        side: {
          pokemon: [{active: true, condition: '100/100'}],
        },
      })
    ).toBe(2);
  });

  test('InfoCoalescer classifies full, partial, and none per-choice compliance', () => {
    const coalescer = new engine.InfoCoalescer();
    const p1 = engine.createInfoLineInterceptor('p1', coalescer);
    const p2 = engine.createInfoLineInterceptor('p2', coalescer);

    // 0 decisions -> none
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p1'))).toBe('none');

    // Intermediate /info without policy followed by final /info with win + policy -> full
    expect(p1('/info {"win":0.5,"depth":3}')).toBe(true);
    expect(p1('/info {"win":0.6,"depth":5,"policy":{"move 1":1}}')).toBe(true);
    coalescer.commitTurn('p1', 1);
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p1'))).toBe('full');

    // Second decision with policy only (no win, no public fields) -> drops to partial
    expect(p1('/info {"policy":{"move 1":1}}')).toBe(true);
    coalescer.commitTurn('p1', 2);
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p1'))).toBe('partial');

    // Third decision missing /info -> inconsistent -> drops to none
    coalescer.commitTurn('p1', 3);
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p1'))).toBe('none');

    // Policy-only before every choice -> partial (at least one valid key before every choice)
    expect(p2('/info {"policy":{"switch 2":1}}')).toBe(true);
    coalescer.commitTurn('p2', 1);
    expect(p2('/info {"depth":4}')).toBe(true);
    coalescer.commitTurn('p2', 2);
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p2'))).toBe('partial');

    // Timeout auto-choose (clearPending) counts as a choice without /info -> none
    expect(p2('/info {"win":0.5,"policy":{"move 1":1}}')).toBe(true);
    coalescer.clearPending('p2');
    expect(engine.classifyInfoStatus(coalescer.getCompliance('p2'))).toBe('none');

    coalescer.reset();
    expect(coalescer.getCompliance('p1')).toEqual(engine.emptyInfoCompliance());
    coalescer.dispose();
  });

  test('BoundedStderrBuffer preserves head/tail around truncation marker', () => {
    const small = new engine.BoundedStderrBuffer({headBytes: 16, tailBytes: 32});
    small.append('boot ok\nturn 1 ok\n');
    expect(small.truncatedBytes).toBe(0);
    expect(small.format()).toBe('boot ok\nturn 1 ok\n');

    const capped = new engine.BoundedStderrBuffer({headBytes: 16, tailBytes: 24});
    capped.append('HEAD-STARTUP-LOG\n');
    capped.append('M'.repeat(200));
    capped.append('\nTAIL-TRACEBACK-END');
    expect(capped.truncatedBytes).toBeGreaterThan(150);
    const out = capped.format();
    expect(out.startsWith('HEAD-STARTUP-LOG\n... [')).toBe(true);
    expect(out).toContain('bytes truncated] ...');
    expect(out.endsWith('TAIL-TRACEBACK-END')).toBe(true);

    const tailOnly = new engine.BoundedStderrBuffer({headBytes: 0, tailBytes: 12});
    tailOnly.append('0123456789ABCDEF');
    expect(tailOnly.format()).toBe('456789ABCDEF');
  });

  test('BoundedStderrBuffer strips non-whitespace control characters', () => {
    const buf = new engine.BoundedStderrBuffer({headBytes: 32, tailBytes: 32});
    buf.append('ok\x00\x01\x1b[31merr\tval\nnext\r\n');
    expect(buf.format()).toBe('ok[31merr\tval\nnext\r\n');
  });

  test('truncateDiagnosticLog bounds oversized battle logs on newline boundaries', () => {
    const log = 'line-one\nline-two\nline-three\n';
    expect(engine.truncateDiagnosticLog(log, 64)).toBe(log);
    expect(engine.truncateDiagnosticLog(log, 20)).toBe('line-one\nline-two');
  });

  test('truncateDiagnosticLog drops incomplete trailing |split| blocks', () => {
    const log = [
      '|start',
      '|split|p1',
      '|switch|p1a: Tauros|Tauros|353/353',
      '|switch|p1a: Tauros|Tauros|100/100',
    ].join('\n');
    // Truncating after `|split|p1` or after its first payload line backs up before `|split|p1`.
    expect(engine.truncateDiagnosticLog(log, 18)).toBe('|start');
    expect(engine.truncateDiagnosticLog(log, 55)).toBe('|start');
  });

  test('createInfoLineInterceptor rejects malformed /info lines', () => {
    const coalescer = new engine.InfoCoalescer({maxIngestsPerTurn: 2});
    const intercept = engine.createInfoLineInterceptor('p1', coalescer);
    expect(intercept('/info not-json')).toBe(false);
    expect(coalescer.getLive('p1')).toBeUndefined();
  });

  test('createInfoLineInterceptor stops intercepting after per-turn cap', () => {
    const coalescer = new engine.InfoCoalescer({maxIngestsPerTurn: 2});
    const intercept = engine.createInfoLineInterceptor('p1', coalescer);
    expect(intercept('/info {"win":0.5}')).toBe(true);
    expect(intercept('/info {"policy":{"move 1":1}}')).toBe(true);
    expect(intercept('/info {"win":0.7}')).toBe(false);
    coalescer.commitTurn('p1', 1);
    expect(intercept('/info {"win":0.8}')).toBe(true);
  });

  test('diagnosticWallCapMillis selects per-format wall caps', () => {
    expect(engine.diagnosticWallCapMillis('gen1ou')).toBe(10 * 60 * 1000);
    expect(engine.diagnosticWallCapMillis('gen3ou')).toBe(8 * 60 * 1000);
    expect(engine.diagnosticWallCapMillis('gen9ou')).toBe(6 * 60 * 1000);
    expect(engine.diagnosticWallCapMillis('gen9randombattle')).toBe(6 * 60 * 1000);
    expect(engine.diagnosticWallCapMillis('gen9championsvgc2026regmc')).toBe(6 * 60 * 1000);
  });

  test('inspectPlayerProtocolChunk classifies invalid-choice error buckets', () => {
    const errors = engine.emptyProtocolErrorCounts();
    const state: engine.ProtocolStrikeState = {
      retryingInvalidChoice: false,
      invalidStrikes: 0,
      lastRequestJson: '{"active":[{}]}',
    };
    engine.inspectPlayerProtocolChunk(
      [
        "|error|[Invalid choice] Can't move: Garchomp's Earthquake is disabled",
        "|error|[Invalid choice] Can't switch: You can't switch to a fainted Pokémon",
        '|error|[Invalid choice] Need a target for Dragon Claw',
        '|error|[Invalid choice] Nothing matches "foo"',
        '|error|[Unavailable choice] Encore forces you to use Protect',
      ].join('\n'),
      state,
      false,
      errors
    );
    expect(errors).toEqual({
      invalidCantMove: 1,
      invalidCantSwitch: 1,
      invalidTarget: 1,
      invalidOther: 1,
      unavailableChoices: 1,
    });
  });

  test('classifySmokeGame treats diagnostic-cap completion as passing', () => {
    expect(engine.classifySmokeGame(
      {winner: 'tie', endReason: 'diagnostic-cap'},
      {label: 'Diagnostic', format: 'gen1ou', selfPlay: true}
    )).toEqual({kind: 'ok'});
  });

  test('classifySmokeGame treats P2 crash during self-play as failure', () => {
    const p2Fault = engine.classifySmokeGame(
      {winner: 'p1', endReason: 'crash'},
      {label: 'Diagnostic', format: 'gen1ou', selfPlay: true, p2Stderr: 'p2 segfault'}
    );
    expect(p2Fault).toEqual({
      kind: 'fail',
      message: 'Diagnostic failed in gen1ou: crash\np2 segfault',
    });
  });

  test('TimeSlicedArenaGame stops cleanly with diagnostic-cap on outer wall cap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-diag-cap-'));
    try {
      const slowScript = path.join(dir, 'slow.js');
      fs.writeFileSync(
        slowScript,
        [
          'const rl = require("readline").createInterface({input: process.stdin});',
          'process.stderr.write("PRE_READY_INIT\\n");',
          'process.stdout.write("/ready\\n");',
          'let n = 0;',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const req = JSON.parse(line.slice(9));',
          '  if (req.wait) return;',
          '  n++;',
          '  process.stderr.write("TURN_" + n + "\\n");',
          '  setTimeout(() => process.stdout.write("default\\n"), n === 1 ? 5 : 150);',
          '});',
        ].join('\n'),
        'utf8'
      );
      const spec: arbiter.AgentLaunchSpec = {
        mode: 'native',
        target: process.execPath,
        args: [slowScript],
      };
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9randombattle',
        seed: '1,2,3,4',
        p1: {spec},
        p2: {spec},
        maxWallMillis: 80,
        stderrCapture: engine.DIAGNOSTIC_STDERR_LIMITS,
        devMode: true,
      }).run();
      expect(res.endReason).toBe('diagnostic-cap');
      expect(res.winner).toBe('tie');
      expect(res.turns).toBeGreaterThanOrEqual(1);
      expect(res.p1.stderr).toContain('PRE_READY_INIT');
      expect(res.p2.stderr).toContain('PRE_READY_INIT');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('BoundedStderrBuffer seals head at multi-byte UTF-8 boundary', () => {
    const buf = new engine.BoundedStderrBuffer({headBytes: 6, tailBytes: 10});
    // 'abcd' (4 bytes) + 'é' (2 bytes) = 6, vs 'abcde' (5 bytes) + 'é' (2 bytes) = 7:
    // head only takes 'abcde' (5 bytes) and must seal so later ASCII never leaks before marker.
    buf.append('abcdeé');
    buf.append('1234567890');
    buf.append('Z');
    const out = buf.format();
    expect(out.startsWith('abcde\n... [')).toBe(true);
    expect(out.endsWith('\n234567890Z')).toBe(true);
    expect(buf.truncatedBytes).toBe(3);
  });

  test('InfoCoalescer.clearPending discards uncommitted turn telemetry', () => {
    const coalescer = new engine.InfoCoalescer();
    coalescer.ingest('p1', {win: 0.72, depth: 5});
    coalescer.clearPending('p1');
    expect(coalescer.commitTurn('p1', 1)).toBeUndefined();
    expect(coalescer.getCommittedByTurn().size).toBe(0);
  });

  test('computeEffectiveCpuCores caps at 10 cores while ignoring non-positive inputs', () => {
    expect(arbiter.computeEffectiveCpuCores(undefined, 1000)).toBeUndefined();
    expect(arbiter.computeEffectiveCpuCores(500, 0)).toBeUndefined();
    expect(arbiter.computeEffectiveCpuCores(10, 1000)).toBeUndefined();
    expect(arbiter.computeEffectiveCpuCores(2540, 1000)).toBe(2.5);
    expect(arbiter.computeEffectiveCpuCores(15000, 1000)).toBe(10);
  });

  test('computeEffectiveGpuPercent caps at 100% while ignoring non-positive inputs', () => {
    expect(arbiter.computeEffectiveGpuPercent(undefined, 1000)).toBeUndefined();
    expect(arbiter.computeEffectiveGpuPercent(0, 1000)).toBeUndefined();
    expect(arbiter.computeEffectiveGpuPercent(500, 0)).toBeUndefined();
    expect(arbiter.computeEffectiveGpuPercent(5050, 5140)).toBe(98.2);
    expect(arbiter.computeEffectiveGpuPercent(1500, 1000)).toBe(100);
  });

  test('spawns p2 only after p1 emits /ready and skips spawning p2 when p1 crashes on init',
    async () => {
      const events: string[] = [];
      const markerFile = path.join(tmpDir, 'p2-spawned.marker');
      const p2MarkerScript = path.join(tmpDir, 'p2-marker-agent.js');
      fs.writeFileSync(
        p2MarkerScript,
        [
          '#!/usr/bin/env node',
          'const fs = require("fs");',
          'const readline = require("readline");',
          `fs.writeFileSync(${JSON.stringify(markerFile)}, "spawned");`,
          'process.stdout.write("/ready\\n");',
          'const rl = readline.createInterface({input: process.stdin});',
          'rl.on("line", line => {',
          '  if (!line.startsWith("|request|")) return;',
          '  const req = JSON.parse(line.slice(9));',
          '  if (req.wait) return;',
          '  process.stdout.write(req.teamPreview ? "/team 123456\\n" : "default\\n");',
          '});',
        ].join('\n'),
        {mode: 0o755}
      );

      // 1. Normal game: p1 spawns, emits /ready, pauses; only then does p2 spawn and pause.
      const game = new arbiter.TimeSlicedArenaGame({
        format: 'gen9customgame',
        seed: '1,2,3,4',
        p1: {spec: {mode: 'native', target: defaultAgentScript}, teamPacked: TEAM_ONE},
        p2: {
          spec: {mode: 'native', target: process.execPath, args: [p2MarkerScript]},
          teamPacked: TEAM_TWO,
        },
        smokeStopAfterTurn: 1,
        devMode: true,
      });
      const internal = game as unknown as {
        spawnPlayer: (slot: 'p1' | 'p2', spec: arbiter.AgentLaunchSpec) => unknown;
        pauseSlot: (player: {slot: 'p1' | 'p2'}) => void;
      };
      const origSpawn = internal.spawnPlayer.bind(game);
      const origPause = internal.pauseSlot.bind(game);
      internal.spawnPlayer = (slot, spec) => {
        events.push(`spawn:${slot}`);
        return origSpawn(slot, spec);
      };
      internal.pauseSlot = player => {
        events.push(`pause:${player.slot}`);
        origPause(player);
      };
      const okRes = await game.run();
      expect(okRes.endReason).toBe('smoke-complete');
      expect(events.slice(0, 4)).toEqual(['spawn:p1', 'pause:p1', 'spawn:p2', 'pause:p2']);

      // 2. If p1 crashes before /ready, p2 is never spawned at all.
      fs.rmSync(markerFile, {force: true});
      const crashInitScript = path.join(tmpDir, 'crash-init-agent.js');
      fs.writeFileSync(crashInitScript, '#!/usr/bin/env node\nprocess.exit(1);\n', {mode: 0o755});
      const failRes = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9customgame',
        seed: '1,2,3,4',
        p1: {
          spec: {mode: 'native', target: process.execPath, args: [crashInitScript]},
          teamPacked: TEAM_ONE,
        },
        p2: {
          spec: {mode: 'native', target: process.execPath, args: [p2MarkerScript]},
          teamPacked: TEAM_TWO,
        },
        devMode: true,
      }).run();
      expect(failRes.winner).toBe('p2');
      expect(failRes.endReason).toBe('crash');
      expect(failRes.p1.exitCode).toBe(1);
      expect(failRes.p2.exitCode).toBeUndefined();
      expect(fs.existsSync(markerFile)).toBe(false);
    });

  test('TimeSlicedArenaGame drains stderr flushed after exit before close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-late-stderr-'));
    try {
      const lateStderrScript = path.join(dir, 'late-stderr.sh');
      fs.writeFileSync(
        lateStderrScript,
        [
          '#!/bin/sh',
          '(sleep 0.02; printf "RuntimeError: late stderr after exit\\n" >&2) &',
          'exit 1',
          '',
        ].join('\n'),
        {mode: 0o755}
      );
      const spec: arbiter.AgentLaunchSpec = {mode: 'native', target: lateStderrScript};
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9customgame',
        seed: '1,2,3,4',
        p1: {spec, teamPacked: TEAM_ONE},
        p2: {spec, teamPacked: TEAM_TWO},
        stderrCapture: engine.DIAGNOSTIC_STDERR_LIMITS,
        devMode: true,
      }).run();
      expect(res.winner).toBe('p2');
      expect(res.endReason).toBe('crash');
      expect(res.p1.stderr).toContain('RuntimeError: late stderr after exit');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('TimeSlicedArenaGame records spawn failure message in stderr', async () => {
    const missingBin = path.join(os.tmpdir(), `pkmn-missing-agent-${process.pid}-${Date.now()}`);
    const spec: arbiter.AgentLaunchSpec = {mode: 'native', target: missingBin};
    const res = await new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {spec, teamPacked: TEAM_ONE},
      p2: {spec, teamPacked: TEAM_TWO},
      stderrCapture: engine.DIAGNOSTIC_STDERR_LIMITS,
      devMode: true,
    }).run();
    expect(res.winner).toBe('p2');
    expect(res.endReason).toBe('crash');
    expect(res.p1.stderr).toContain('[arena] spawn failed:');
    expect(res.p1.stderr).toContain('ENOENT');
  });

  test('stopPlayerForRamRead invokes cleanupSlot on already-closed container slots', async () => {
    const game = new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {spec: {mode: 'container', target: 'localhost/p1'}, teamPacked: TEAM_ONE},
      p2: {spec: {mode: 'container', target: 'localhost/p2'}, teamPacked: TEAM_TWO},
      devMode: false,
    });
    const cleaned: string[] = [];
    const internal = game as unknown as {
      cleanupSlot(player: {slot: string; lifecycle: {cleanedUp: boolean}}): void;
      stopPlayerForRamRead(player: {
        slot: string;
        spec: {mode: 'container' | 'native'};
        proc: {pid?: number; stdin: {end(): void}};
        lifecycle: {exited: boolean; closed: boolean; cleanedUp: boolean};
      }): Promise<void>;
    };
    internal.cleanupSlot = player => {
      cleaned.push(player.slot);
      player.lifecycle.cleanedUp = true;
    };
    await internal.stopPlayerForRamRead({
      slot: 'p1',
      spec: {mode: 'container'},
      proc: {pid: 99999, stdin: {end() {}}},
      lifecycle: {exited: true, closed: true, cleanedUp: false},
    });
    expect(cleaned).toEqual(['p1']);
  });

  test('container pause timeout voids the game with arena-error', () => {
    const game = new arbiter.TimeSlicedArenaGame({
      format: 'gen9customgame',
      seed: '1,2,3,4',
      p1: {spec: {mode: 'container', target: 'localhost/p1'}, teamPacked: TEAM_ONE},
      p2: {spec: {mode: 'container', target: 'localhost/p2'}, teamPacked: TEAM_TWO},
      devMode: false,
    });
    const internal = game as unknown as {
      ended: boolean;
      winner: 'p1' | 'p2' | 'tie';
      endReason: string;
      cleanupSlot(player: unknown): void;
      handlePauseError(
        player: {
          slot: 'p1' | 'p2';
          spec: {mode: 'container' | 'native'};
          lifecycle: {exited: boolean};
          io: {stderrBuf: {append(chunk: string): void}};
        },
        err: unknown
      ): void;
    };
    silenceConsole('error');
    internal.cleanupSlot = () => {};
    internal.handlePauseError(
      {
        slot: 'p1',
        spec: {mode: 'container'},
        lifecycle: {exited: false},
        io: {stderrBuf: {append() {}}},
      },
      Object.assign(new Error('pause timed out'), {code: 'ETIMEDOUT'})
    );
    expect(internal.ended).toBe(true);
    expect(internal.winner).toBe('tie');
    expect(internal.endReason).toBe('arena-error');
    expect(engine.INFRA_VOID_REASONS.has(internal.endReason)).toBe(true);
    expect(
      engine.classifySmokeGame(
        {winner: internal.winner, endReason: internal.endReason},
        {label: 'smoke', format: 'gen9ou'}
      ).kind
    ).toBe('infra');
  });

  function writeUtmBo3Agent(dir: string, name: string, opts: {
    team: string;
    movesByGame: string[];
    crashAfterGame1?: boolean;
    markerFile?: string;
    utmSeenFile?: string;
  }): arbiter.AgentLaunchSpec {
    const scriptPath = path.join(dir, `${name}.js`);
    fs.writeFileSync(
      scriptPath,
      [
        'const fs = require("fs");',
        'const rl = require("readline").createInterface({input: process.stdin});',
        `const movesByGame = ${JSON.stringify(opts.movesByGame)};`,
        `const crashAfterGame1 = ${JSON.stringify(Boolean(opts.crashAfterGame1))};`,
        `const markerFile = ${JSON.stringify(opts.markerFile ?? '')};`,
        `const utmSeenFile = ${JSON.stringify(opts.utmSeenFile ?? '')};`,
        'let gameIdx = 0;',
        `process.stdout.write("/utm " + ${JSON.stringify(opts.team)} + "\\n");`,
        'rl.on("line", line => {',
        '  if (line.startsWith("|utm|") && utmSeenFile) {',
        '    fs.appendFileSync(utmSeenFile, line + "\\n");',
        '  }',
        '  if (line.startsWith("|player|p1|")) {',
        '    gameIdx++;',
        '    if (markerFile) fs.appendFileSync(markerFile, process.pid + ":g" + gameIdx + "\\n");',
        '    return;',
        '  }',
        '  if ((line.startsWith("|win|") || line === "|tie") && ' +
          'crashAfterGame1 && gameIdx === 1) {',
        '    process.exit(1);',
        '  }',
        '  if (!line.startsWith("|request|")) return;',
        '  const req = JSON.parse(line.slice(9));',
        '  if (req.wait) return;',
        '  if (req.teamPreview) {',
        '    process.stdout.write("team 1\\n");',
        '    return;',
        '  }',
        '  const move = movesByGame[Math.max(0, gameIdx - 1)] || "default";',
        '  process.stdout.write(move + "\\n");',
        '});',
      ].join('\n'),
      'utf8'
    );
    return {mode: 'native', target: process.execPath, args: [scriptPath]};
  }

  // Legal Gen 9 OU 1-Pokemon mirror where `move 1` (Outrage) deterministically OHKOs on Turn 1
  // while `move 2` (Swords Dance) does no damage.
  const BO3_LEGAL_TEAM =
    'Garchomp|||RoughSkin|Outrage,SwordsDance|Adamant|,252,,,,252|||||';

  test('plays persistent-process Bo3 with /utm teams without sending |utm|', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-arbiter-'));
    try {
      const markerP1 = path.join(dir, 'p1-games.log');
      const utmSeen = path.join(dir, 'utm-seen.log');
      const p1Spec = writeUtmBo3Agent(dir, 'p1-wlw', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1', 'move 2', 'move 1'],
        markerFile: markerP1,
        utmSeenFile: utmSeen,
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-wlw', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 1', 'move 2'],
        utmSeenFile: utmSeen,
      });
      const seenGames: number[] = [];
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '1,2,3,4',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
        onGameEnd: g => { seenGames.push(g.gameNumber); },
      }).run();

      expect(res.outcome).toBe('W');
      expect(res.winner).toBe('p1');
      expect(res.games.map(g => g.outcome)).toEqual(['W', 'L', 'W']);
      expect(seenGames).toEqual([1, 2, 3]);
      expect(res.games[0].seed).toBe(engine.deriveGameSeed('1,2,3,4', 1));
      expect(res.games[1].seed).toBe(engine.deriveGameSeed('1,2,3,4', 2));
      expect(res.games[2].seed).toBe(engine.deriveGameSeed('1,2,3,4', 3));
      expect(res.p1.teamPacked).toBeTruthy();
      expect(res.p2.teamPacked).toBeTruthy();
      const markers = fs.readFileSync(markerP1, 'utf8').trim().split('\n');
      expect(markers).toHaveLength(3);
      const pids = new Set(markers.map(m => m.split(':')[0]));
      expect(pids.size).toBe(1);
      expect(markers.map(m => m.split(':')[1])).toEqual(['g1', 'g2', 'g3']);
      expect(fs.existsSync(utmSeen)).toBe(false);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('stops persistent Bo3 early upon a 2-0 sweep clinch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-sweep-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-ww', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1', 'move 1', 'move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-ww', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 2', 'move 2'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '2,3,4,5',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.outcome).toBe('W');
      expect(res.games.map(g => g.outcome)).toEqual(['W', 'W']);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('forfeits Bo3 with 2 synthetic games on illegal /utm team', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-illegal-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-bad', {
        team: 'Mewtwo|||Pressure|Psystrike|||||||',
        movesByGame: ['move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-ok', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '3,4,5,6',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.outcome).toBe('L');
      expect(res.winner).toBe('p2');
      expect(res.endReason).toBe('invalid-choice');
      expect(res.games).toHaveLength(2);
      expect(
        res.games.every(g => g.outcome === 'L' && g.endReason === 'invalid-choice')
      ).toBe(true);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('forfeits Game 2 immediately when a persistent Bo3 agent crashes after Game 1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-crash-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-ok', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1', 'move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-crash', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 2'],
        crashAfterGame1: true,
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '4,5,6,7',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.outcome).toBe('W');
      expect(res.games.map(g => g.outcome)).toEqual(['W', 'W']);
      expect(res.games[1].endReason).toBe('crash');
      expect(res.games[1].turns).toBe(0);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  for (const [label, badTeam] of [
    ['malformed JSON /utm payload', '[bad-json]'],
    ['null-element JSON /utm payload', '[null]'],
    ['primitive-element JSON /utm payload', '[1]'],
    ['bare empty /utm line', ''],
    ['control-char /utm payload', `${BO3_LEGAL_TEAM}\x1b[31m`],
    ['oversized /utm payload', `${BO3_LEGAL_TEAM}${'x'.repeat(9000)}`],
  ] as const) {
    test(`forfeits Bo3 cleanly on ${label}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-malformed-utm-'));
      try {
        const p1Spec = writeUtmBo3Agent(dir, 'p1-bad', {
          team: badTeam,
          movesByGame: ['move 1'],
        });
        const p2Spec = writeUtmBo3Agent(dir, 'p2-ok', {
          team: BO3_LEGAL_TEAM,
          movesByGame: ['move 1'],
        });
        const res = await new arbiter.TimeSlicedArenaGame({
          format: 'gen9ou',
          bestOf: 3,
          selfProvidedTeam: true,
          seed: '5,6,7,8',
          p1: {spec: p1Spec},
          p2: {spec: p2Spec},
          devMode: true,
        }).run();

        expect(res.outcome).toBe('L');
        expect(res.winner).toBe('p2');
        expect(res.endReason).toBe('invalid-choice');
        expect(res.games).toHaveLength(2);
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    });
  }

  test('strips cosmetic pokeball payload from /utm team', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-pokeball-'));
    try {
      const bloatedTeam = `${BO3_LEGAL_TEAM},,${'x'.repeat(512)}`;
      const p1Spec = writeUtmBo3Agent(dir, 'p1-ball', {
        team: bloatedTeam,
        movesByGame: ['move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-clean', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 1,
        selfProvidedTeam: true,
        seed: '6,7,8,9',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.outcome).toBe('W');
      expect(res.p1.teamPacked).toBeDefined();
      expect(res.p1.teamPacked).not.toContain('xxxx');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('omits Game 1 initMillis from Games 2+ Bo3 heartbeats', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-init-omit-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-init', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1', 'move 2', 'move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-init', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 1', 'move 2'],
      });
      const seenInitByGame = new Map<number, Array<number | undefined>>();
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '7,8,9,10',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
        onTurn: info => {
          const list = seenInitByGame.get(info.game) ?? [];
          list.push(info.p1.initMillis, info.p2.initMillis);
          seenInitByGame.set(info.game, list);
        },
      }).run();

      expect(res.games).toHaveLength(3);
      expect(res.games[0].p1.initMillis).toBeGreaterThan(0);
      expect(res.games[1].p1.initMillis).toBe(0);
      expect(res.games[1].p2.initMillis).toBe(0);
      expect(res.games[2].p1.initMillis).toBe(0);
      expect(res.games[2].p2.initMillis).toBe(0);
      expect(seenInitByGame.get(2)?.every(v => v === undefined)).toBe(true);
      expect(seenInitByGame.get(3)?.every(v => v === undefined)).toBe(true);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('continues Bo3 through Game 3 after a Game 1 turn-limit tie', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-tie-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-tie', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 1', 'move 2'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-tie', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 2', 'move 1'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '8,9,10,11',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
        maxTurns: 1,
      }).run();

      expect(res.games.map(g => g.outcome)).toEqual(['T', 'W', 'L']);
      expect(res.games[0].endReason).toBe('tie-1-turns');
      expect(res.outcome).toBe('T');
      expect(res.winner).toBe('tie');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('resets invalid-choice strikes across Bo3 games after a Game 1 forfeit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-strikes-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-strikes', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 99', 'move 1', 'move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-strikes', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 2', 'move 2', 'move 2'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '9,10,11,12',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.games.map(g => g.outcome)).toEqual(['L', 'W', 'W']);
      expect(res.games[0].endReason).toBe('invalid-choice');
      expect(res.outcome).toBe('W');
      expect(res.winner).toBe('p1');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('awards Bo3 forfeit win to P1 when P2 /utm team is illegal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-bo3-p2-illegal-'));
    try {
      const p1Spec = writeUtmBo3Agent(dir, 'p1-ok', {
        team: BO3_LEGAL_TEAM,
        movesByGame: ['move 1'],
      });
      const p2Spec = writeUtmBo3Agent(dir, 'p2-bad', {
        team: 'Mewtwo|||Pressure|Psystrike|||||||',
        movesByGame: ['move 1'],
      });
      const res = await new arbiter.TimeSlicedArenaGame({
        format: 'gen9ou',
        bestOf: 3,
        selfProvidedTeam: true,
        seed: '10,11,12,13',
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        devMode: true,
      }).run();

      expect(res.outcome).toBe('W');
      expect(res.winner).toBe('p1');
      expect(res.endReason).toBe('invalid-choice');
      expect(res.games).toHaveLength(2);
      expect(
        res.games.every(g => g.outcome === 'W' && g.endReason === 'invalid-choice')
      ).toBe(true);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});
