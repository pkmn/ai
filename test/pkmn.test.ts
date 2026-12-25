import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {ALL_SLOTS, Database} from '../db';
import * as auth from '../server/auth';
import {extractGlobalCliFlags} from '../tools/mock';
import {parseArgs, runPkmnCli} from '../tools/pkmn';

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
        category: 'WW',
        games: [
          {
            gameNumber: 1,
            seed: 'sodium,1',
            outcome: 'W',
            turns: 25,
            endReason: 'normal',
            p1: {peakRam: 800, bankSeconds: 140, meanTurnMillis: 200},
            p2: {peakRam: 900, bankSeconds: 140, meanTurnMillis: 200},
          },
          {
            gameNumber: 2,
            seed: 'sodium,1',
            outcome: 'W',
            turns: 27,
            endReason: 'normal',
            p1: {peakRam: 800, bankSeconds: 140, meanTurnMillis: 200},
            p2: {peakRam: 900, bankSeconds: 140, meanTurnMillis: 200},
          },
        ],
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
      const seed = `sodium,${i}`;
      const gOut: 'W' | 'L' = win ? 'W' : 'L';
      const res = db.recordCompletedMatch({
        match: {
          id: `gen1ou-settle-${String(i).padStart(4, '0')}`,
          ladderId: 'gen1ou20261109',
          p1VersionId,
          p2VersionId,
          seed,
          category: win ? 'WW' : 'LL',
          games: [
            {
              gameNumber: 1,
              seed,
              outcome: gOut,
              turns: 30,
              endReason: 'normal',
              p1: {peakRam: 700, bankSeconds: 140, meanTurnMillis: 200},
              p2: {peakRam: 900, bankSeconds: 140, meanTurnMillis: 200},
            },
            {
              gameNumber: 2,
              seed,
              outcome: gOut,
              turns: 30,
              endReason: 'normal',
              p1: {peakRam: 700, bankSeconds: 140, meanTurnMillis: 200},
              p2: {peakRam: 900, bankSeconds: 140, meanTurnMillis: 200},
            },
          ],
          completedAt: 1_760_000_600 + i,
        },
      });
      expect(res.duplicate).toBe(false);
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

  test('set-ladder-status settling promotes private byot logs', async () => {
    const pubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-cli-byot-'));
    try {
      const lid = 'gen9championsvgc2026regmdbo3';
      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_760_000_790);
      db.syncLaddersFromYaml(`
- name: VGC Bo3
  id: ${lid}
  format: gen9championsvgc2026regmdbo3
  version: '0.11.0'
  team: byot
  status: active
`, 1_760_000_800);
      const privDir = path.join(pubDir, 'arena', 'ladders', '.private', lid);
      fs.mkdirSync(privDir, {recursive: true});
      fs.writeFileSync(path.join(privDir, 'm1a.log.json'), '{"log":[]}\n');
      fs.writeFileSync(path.join(privDir, 'm1b.log.json'), '{"log":[]}\n');

      await runPkmnCli(
        ['set-ladder-status', lid, 'settling'],
        {db, publicDir: pubDir, now: 1_760_000_810, log}
      );
      expect(db.getLadder(lid)?.status).toBe('settling');
      expect(fs.existsSync(path.join(pubDir, 'arena', 'ladders', lid, 'm1a.log.json'))).toBe(true);
      expect(fs.existsSync(path.join(pubDir, 'arena', 'ladders', lid, 'm1b.log.json'))).toBe(true);
      expect(fs.existsSync(privDir)).toBe(false);
    } finally {
      fs.rmSync(pubDir, {recursive: true, force: true});
    }
  });

  test('publish-ladder-archive rejects active byot ladders while accepting settling', async () => {
    const pubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-cli-byot-arch-'));
    try {
      const lid = 'gen9championsvgc2026regmdbo3';
      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_760_000_790);
      db.syncLaddersFromYaml(`
- name: VGC Bo3
  id: ${lid}
  format: gen9championsvgc2026regmdbo3
  version: '0.11.0'
  team: byot
  status: active
`, 1_760_000_800);
      const src = path.join(pubDir, 'src.tar.zst');
      fs.writeFileSync(src, 'archive-bytes');

      await expect(runPkmnCli(
        ['publish-ladder-archive', lid, src],
        {db, publicDir: pubDir, now: 1_760_000_810, log}
      )).rejects.toThrow(/must be settling or archived/);

      db.setLadderStatus(lid, 'settling', 1_760_000_820);
      await runPkmnCli(
        ['publish-ladder-archive', lid, src],
        {db, publicDir: pubDir, now: 1_760_000_830, log}
      );
      expect(
        fs.existsSync(path.join(pubDir, 'arena', 'ladders', lid, `${lid}-logs.tar.zst`))
      ).toBe(true);
    } finally {
      fs.rmSync(pubDir, {recursive: true, force: true});
    }
  });

  test('create-tournament rejects --team byot', async () => {
    await expect(runPkmnCli(
      [
        'create-tournament', '9', '--name', 'Bad Team Mode', '--format', 'gen1ou',
        '--version', '0.11.0', '--team', 'byot', '--starts', '2026-12-01T00:00:00Z',
      ],
      {db, now: 1_760_000_840, log}
    )).rejects.toThrow(/--team must be harvested, random, pools, or custom/);
  });
});
