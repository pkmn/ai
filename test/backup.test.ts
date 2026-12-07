import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import polka from 'polka';

import * as archive from '../arena/archive';
import * as arenaDb from '../arena/db';
import * as db from '../db';
import * as serverArena from '../server/arena';
import {installHeadSupport, root} from '../static/util';
import * as verify from '../tools/verify';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

async function startTestServer(
  database: db.Database,
  backupDir: string,
  publicDir: string,
  arenaSecret: string
): Promise<{baseUrl: string; close: () => Promise<void>}> {
  const app = polka();
  installHeadSupport(app);
  const handle = serverArena.register(app, {
    db: database,
    publicDir,
    backupDir,
    arenaSecret,
  });
  const server = http.createServer((req, res) => {
    (app.handler as http.RequestListener)(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected ephemeral TCP port');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      handle.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function makeSeededVpsBackupZst(
  dir: string,
  filename: string,
  nowSeconds: number
): {zstPath: string; firstLadderId: string} {
  const rawPath = path.join(dir, 'seed-vps.sqlite');
  const database = new db.Database(rawPath, {now: nowSeconds});
  let firstLadderId: string;
  try {
    database.syncLadders(undefined, nowSeconds);
    database.syncProjects(undefined, undefined, nowSeconds);
    const ladders = database.getLadders();
    const firstLadder = ladders[0];
    firstLadderId = firstLadder.id;
    const agent = database.getAgentBySlug('foul-play');
    if (agent) {
      database.setAgentLadder('foul-play', firstLadder.slot, true, nowSeconds);
      database.createSubmission({
        agentId: agent.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/fp.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [firstLadderId],
        now: nowSeconds,
      });
    }
  } finally {
    database.close();
  }
  const zstPath = path.join(dir, filename);
  fs.writeFileSync(zstPath, zlib.zstdCompressSync(fs.readFileSync(rawPath)));
  fs.rmSync(rawPath, {force: true});
  return {zstPath, firstLadderId};
}

function makeSeededArenaBackupZst(dir: string, filename: string): string {
  const rawPath = path.join(dir, 'seed-arena.sqlite');
  const database = new arenaDb.Database(rawPath);
  try {
    database.nextMatchSequence('gen9ou');
    database.upsertLocalAgent({
      versionId: 1,
      agentId: 1,
      slug: 'foul-play',
      version: '1.0.0',
      mode: 'native',
      target: 'foul-play-1.0.0-v1',
      residency: 'hot',
      unpackedBytes: 1024,
      now: 1_760_000_000,
    });
  } finally {
    database.close();
  }
  const zstPath = path.join(dir, filename);
  fs.writeFileSync(zstPath, zlib.zstdCompressSync(fs.readFileSync(rawPath)));
  fs.rmSync(rawPath, {force: true});
  return zstPath;
}

function makeSampleLogArchive(dir: string, filename: string): string {
  const logDir = path.join(dir, 'raw-logs');
  fs.mkdirSync(logDir, {recursive: true});
  fs.writeFileSync(
    path.join(logDir, 'gen9ou-0000001a.log.json'),
    JSON.stringify({log: ['|start', '|turn|1', '|win|P1']}) + '\n'
  );
  fs.writeFileSync(
    path.join(logDir, 'gen9ou-0000001b.log.json'),
    JSON.stringify({log: ['|start', '|turn|1', '|win|P2']}) + '\n'
  );
  const dest = path.join(dir, filename);
  archive.packDirectoryLogs(logDir, dest, {prefix: '2026-12-01', preset: 'fast'});
  return dest;
}

function populateSampleBackups(backupDir: string): {newerPayload: Buffer; expectedSha: string} {
  const older = path.join(backupDir, 'arena-20261130T095000Z.sqlite.zst');
  const newer = path.join(backupDir, 'arena-20261201T095000Z.sqlite.zst');
  const tempDot = path.join(backupDir, '.arena-20261202T095000Z.sqlite.zst');
  const olderPayload = zlib.zstdCompressSync(Buffer.from('older-db'));
  const newerPayload = zlib.zstdCompressSync(Buffer.from('newer-db'));
  fs.writeFileSync(older, olderPayload);
  fs.writeFileSync(newer, newerPayload);
  fs.writeFileSync(tempDot, zlib.zstdCompressSync(Buffer.from('partial-temp')));
  fs.utimesSync(older, 1_700_000_000, 1_700_000_000);
  fs.utimesSync(newer, 1_700_086_400, 1_700_086_400);
  fs.utimesSync(tempDot, 1_700_172_800, 1_700_172_800);
  return {
    newerPayload,
    expectedSha: crypto.createHash('sha256').update(newerPayload).digest('hex'),
  };
}

describe('backups and verification', () => {
  test('pkmn.ai-backup.timer runs daily at 09:50 UTC', () => {
    const timer = fs.readFileSync(root('config', 'pkmn.ai-backup.timer'), 'utf8');
    expect(timer).toContain('OnCalendar=*-*-* 09:50:00 UTC');
  });

  test('pkmn.ai-backup.service stages, quick-checks, verifies zstd, and prunes', () => {
    const service = fs.readFileSync(root('config', 'pkmn.ai-backup.service'), 'utf8');
    expect(service).toContain('WorkingDirectory=/var/lib/pkmn');
    expect(service).toContain('/var/lib/pkmn/backups/.arena-$ts.sqlite');
    expect(service).toContain('tmp_zst="$tmp.zst"');
    // Systemd substitutes `${var}` anywhere inside ExecStart= before invoking bash.
    expect(service).not.toMatch(/ExecStart=.*\$\{/);
    expect(service).toContain('PRAGMA quick_check;');
    expect(service).toContain('ERROR: SQLite quick_check failed: $check');
    expect(service).toContain('zstd -q -t "$tmp_zst"');
    expect(service).toContain('mv -f "$tmp_zst" "/var/lib/pkmn/backups/arena-$ts.sqlite.zst"');
    expect(service).toContain('-maxdepth 1 -name "arena-*.sqlite.zst" -mtime +30 -delete');
  });

  test('archive.sh traps SIGTERM/SIGINT so on_exit records failures', () => {
    const script = fs.readFileSync(root('arena', 'scripts', 'archive.sh'), 'utf8');
    expect(script).toContain('trap on_exit EXIT');
    expect(script).toContain("trap 'exit 143' TERM");
    expect(script).toContain("trap 'exit 130' INT");
  });

  test('GET /api/arena/backup rejects unauthenticated requests with 401', async () => {
    const tmpDir = makeTempDir('pkmn-api-backup-401-');
    const backupDir = path.join(tmpDir, 'backups');
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(publicDir, {recursive: true});

    const database = new db.Database(':memory:');
    const srv = await startTestServer(database, backupDir, publicDir, 'test-arena-secret-value');
    try {
      const res = await fetch(`${srv.baseUrl}/api/arena/backup`);
      expect(res.status).toBe(401);
    } finally {
      await srv.close();
      database.close();
    }
  });

  test('GET /api/arena/backup returns 404 when no backups exist', async () => {
    const tmpDir = makeTempDir('pkmn-api-backup-404-');
    const backupDir = path.join(tmpDir, 'backups');
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(publicDir, {recursive: true});

    const database = new db.Database(':memory:');
    const secret = 'test-arena-secret-value';
    const srv = await startTestServer(database, backupDir, publicDir, secret);
    try {
      const res = await fetch(`${srv.baseUrl}/api/arena/backup`, {
        headers: {authorization: `Bearer ${secret}`},
      });
      expect(res.status).toBe(404);
    } finally {
      await srv.close();
      database.close();
    }
  });

  test('GET /api/arena/backup streams newest finalized backup ignoring dot temps', async () => {
    const tmpDir = makeTempDir('pkmn-api-backup-get-');
    const backupDir = path.join(tmpDir, 'backups');
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(publicDir, {recursive: true});
    const {newerPayload, expectedSha} = populateSampleBackups(backupDir);

    const database = new db.Database(':memory:');
    const secret = 'test-arena-secret-value';
    const srv = await startTestServer(database, backupDir, publicDir, secret);
    try {
      const res = await fetch(`${srv.baseUrl}/api/arena/backup`, {
        headers: {authorization: `Bearer ${secret}`},
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/zstd');
      expect(res.headers.get('x-backup-filename')).toBe('arena-20261201T095000Z.sqlite.zst');
      expect(res.headers.get('x-content-sha256')).toBe(expectedSha);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(newerPayload)).toBe(true);
    } finally {
      await srv.close();
      database.close();
    }
  });

  test('HEAD /api/arena/backup returns digest headers with an empty body', async () => {
    const tmpDir = makeTempDir('pkmn-api-backup-head-');
    const backupDir = path.join(tmpDir, 'backups');
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(publicDir, {recursive: true});
    const {newerPayload, expectedSha} = populateSampleBackups(backupDir);

    const database = new db.Database(':memory:');
    const secret = 'test-arena-secret-value';
    const srv = await startTestServer(database, backupDir, publicDir, secret);
    try {
      const res = await fetch(`${srv.baseUrl}/api/arena/backup`, {
        method: 'HEAD',
        headers: {authorization: `Bearer ${secret}`},
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-backup-filename')).toBe('arena-20261201T095000Z.sqlite.zst');
      expect(res.headers.get('x-content-sha256')).toBe(expectedSha);
      expect(res.headers.get('content-length')).toBe(String(newerPayload.length));
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    } finally {
      await srv.close();
      database.close();
    }
  });

  test('verifyTarZstEntries counts entries in valid multi-log archives', async () => {
    const tmpDir = makeTempDir('pkmn-tar-valid-');
    const valid = makeSampleLogArchive(tmpDir, 'valid.tar.zst');
    const stats = await archive.verifyTarZstEntries(valid);
    expect(stats.entries).toBe(2);
    expect(stats.logEntries).toBe(2);
    expect(stats.uncompressedBytes).toBeGreaterThan(0);
  });

  test('verifyTarZstEntries rejects corrupt tar headers', async () => {
    const tmpDir = makeTempDir('pkmn-tar-corrupt-');
    const corrupt = path.join(tmpDir, 'corrupt.tar.zst');
    fs.writeFileSync(corrupt, zlib.zstdCompressSync(Buffer.from('not-a-valid-tar-header')));
    await expect(archive.verifyTarZstEntries(corrupt)).rejects.toThrow();
  });

  test('verifyTarZstEntries rejects empty tar archives', async () => {
    const tmpDir = makeTempDir('pkmn-tar-empty-');
    const emptyTar = path.join(tmpDir, 'empty.tar.zst');
    fs.writeFileSync(emptyTar, zlib.zstdCompressSync(Buffer.alloc(1024)));
    await expect(archive.verifyTarZstEntries(emptyTar)).rejects.toThrow(/no file entries/i);
  });

  test('verify prints usage when invoked without a subcommand', async () => {
    const lines: string[] = [];
    await verify.run([], {log: line => lines.push(line)});
    expect(lines.join('\n')).toContain('Usage: verify <command> [options]');
    expect(lines.join('\n')).toContain('backup [options]');
  });

  test('verify rejects unknown subcommands', async () => {
    await expect(verify.run(['bogus'], {log: () => {}})).rejects.toThrow(
      /Unknown verify command "bogus"/
    );
  });

  test('verify backup validates local backups with HTTP smoke server', async () => {
    const tmpDir = makeTempDir('pkmn-verify-local-');
    const nowSeconds = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const {zstPath: vpsZst, firstLadderId} = makeSeededVpsBackupZst(
      tmpDir,
      'arena-20261201T095015Z.sqlite.zst',
      nowSeconds
    );
    const arenaZst = makeSeededArenaBackupZst(tmpDir, 'arena-state-2026-12-01.sqlite.zst');
    fs.utimesSync(arenaZst, nowSeconds - 2 * 3600, nowSeconds - 2 * 3600);
    const logsZst = makeSampleLogArchive(tmpDir, '2026-12-01.tar.zst');

    const lines: string[] = [];
    await verify.run(
      [
        'backup',
        '--vps-backup',
        vpsZst,
        '--arena-backup',
        arenaZst,
        '--log-archive',
        logsZst,
        '--max-age-hours',
        '36',
      ],
      {
        now: nowSeconds,
        log: line => lines.push(line),
      }
    );
    expect(
      lines.some(
        l => l.startsWith('PASS [vps]:') && l.includes(`server OK (${firstLadderId})`)
      )
    ).toBe(true);
    expect(lines.some(l => l.startsWith('PASS [arena]:') && l.includes('seq=1'))).toBe(true);
    expect(lines.some(l => l.startsWith('PASS [logs]:') && l.includes('logs=2/2'))).toBe(true);
  });

  test('verify backup discovers GCS objects using updatedAtMillis for freshness', async () => {
    const tmpDir = makeTempDir('pkmn-verify-gcs-');
    const seedNow = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const {zstPath: vpsZst} = makeSeededVpsBackupZst(
      tmpDir,
      'arena-20261201T095015Z.sqlite.zst',
      seedNow
    );
    const arenaZst = makeSeededArenaBackupZst(tmpDir, 'arena-state-2026-12-01.sqlite.zst');
    const logsZst = makeSampleLogArchive(tmpDir, '2026-12-01.tar.zst');

    const gcsNow = Math.floor(Date.UTC(2026, 11, 2, 11, 0, 0) / 1000);
    const gcsLines: string[] = [];
    await verify.run(['backup', '--skip-server', '--max-age-hours', '26'], {
      now: gcsNow,
      log: line => gcsLines.push(line),
      listGcs: prefix => {
        if (prefix.endsWith('/db-backups/vps/')) {
          return [
            '  100  2026-11-30T09:50:15Z  ' +
              'gs://pkmn-arena/db-backups/vps/arena-20261130T095015Z.sqlite.zst',
            '  200  2026-12-01T09:50:15Z  ' +
              'gs://pkmn-arena/db-backups/vps/arena-20261201T095015Z.sqlite.zst',
          ].join('\n');
        }
        if (prefix.endsWith('/db-backups/')) {
          return [
            '  150  2026-12-01T10:13:49Z  ' +
              'gs://pkmn-arena/db-backups/arena-state-2026-12-01.sqlite.zst',
          ].join('\n');
        }
        return [
          'gs://pkmn-arena/archives/gen9ou202612/2026-12/:',
          '  120  2026-12-01T10:01:00Z  ' +
            'gs://pkmn-arena/archives/gen9ou202612/2026-12/2026-12-01.tar.zst',
        ].join('\n');
      },
      downloadGcs: (uri, destPath) => {
        if (uri.includes('/db-backups/vps/')) fs.copyFileSync(vpsZst, destPath);
        else if (uri.includes('arena-state-')) fs.copyFileSync(arenaZst, destPath);
        else fs.copyFileSync(logsZst, destPath);
      },
    });
    expect(gcsLines.filter(l => l.startsWith('PASS ['))).toHaveLength(3);
  });

  test('verify backup rejects unknown CLI flags', async () => {
    await expect(verify.run(['backup', '--bogus-flag'])).rejects.toThrow(
      /Unknown flag "--bogus-flag"/
    );
  });

  test('verify backup fails on corrupt SQLite database payload', async () => {
    const tmpDir = makeTempDir('pkmn-verify-bad-sqlite-');
    const nowSeconds = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const corruptSqliteZst = path.join(tmpDir, 'arena-20261201T095000Z.sqlite.zst');
    fs.writeFileSync(corruptSqliteZst, zlib.zstdCompressSync(Buffer.from('not-a-sqlite-db')));
    await expect(
      verify.run(
        ['backup', '--vps-backup', corruptSqliteZst, '--skip-arena', '--skip-logs'],
        {now: nowSeconds, log: () => {}}
      )
    ).rejects.toThrow(/Backup verification failed/);
  });

  test('verify backup fails on corrupt zstd stream', async () => {
    const tmpDir = makeTempDir('pkmn-verify-bad-zst-');
    const nowSeconds = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const corruptZst = path.join(tmpDir, 'arena-state-2026-12-01.sqlite.zst');
    fs.writeFileSync(corruptZst, Buffer.from('not-zstd-bytes'));
    await expect(
      verify.run(
        ['backup', '--arena-backup', corruptZst, '--skip-vps', '--skip-logs'],
        {now: nowSeconds, log: () => {}}
      )
    ).rejects.toThrow(/Backup verification failed/);
  });

  test('verify backup fails on stale backups exceeding --max-age-hours', async () => {
    const tmpDir = makeTempDir('pkmn-verify-stale-');
    const nowSeconds = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const {zstPath: staleVpsZst} = makeSeededVpsBackupZst(
      tmpDir,
      'arena-20261129T095000Z.sqlite.zst',
      nowSeconds
    );
    await expect(
      verify.run(
        [
          'backup',
          '--vps-backup',
          staleVpsZst,
          '--skip-arena',
          '--skip-logs',
          '--max-age-hours',
          '36',
        ],
        {now: nowSeconds, log: () => {}}
      )
    ).rejects.toThrow(/Backup verification failed/);
  });

  test('verify backup rejects --serve when --skip-vps or --skip-arena is set', async () => {
    await expect(
      verify.run(['backup', '--serve', '--skip-vps'], {log: () => {}})
    ).rejects.toThrow(/--serve requires both VPS and Arena backups/);
  });

  test('serveRestoredArena plays a real baseline mirror match on restored DBs', async () => {
    const tmpDir = makeTempDir('pkmn-verify-serve-');
    const nowSeconds = Math.floor(Date.UTC(2026, 11, 1, 12, 0, 0) / 1000);
    const vpsSqlite = path.join(tmpDir, 'vps-restored.sqlite');
    const arenaSqlite = path.join(tmpDir, 'arena-restored.sqlite');

    const vps = new db.Database(vpsSqlite, {now: nowSeconds});
    let v1Id: number;
    let v2Id: number;
    let a1Id: number;
    let a2Id: number;
    let a1Slug: string;
    let a2Slug: string;
    try {
      vps.syncLadders(undefined, nowSeconds);
      vps.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      b: b.2\n',
        undefined,
        nowSeconds
      );
      const rand = vps.getLadders().find(l => l.team === 'random')!;
      const a1 = vps.getAgentBySlug('alpha')!;
      const a2 = vps.getAgentBySlug('beta')!;
      a1Id = a1.id;
      a2Id = a2.id;
      a1Slug = a1.slug;
      a2Slug = a2.slug;
      vps.setAgentLadder(a1.slug, rand.slot, true, nowSeconds);
      vps.setAgentLadder(a2.slug, rand.slot, true, nowSeconds);
      const s1 = vps.createSubmission({
        agentId: a1.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/fp.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [rand.id],
        now: nowSeconds,
      });
      const s2 = vps.createSubmission({
        agentId: a2.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/0-error:1.0.0',
        sha256: 'b'.repeat(64),
        ladderIds: [rand.id],
        now: nowSeconds,
      });
      vps.applySubmissionStatus({versionId: s1.id, smokeStatus: 'passed', now: nowSeconds + 1});
      vps.applySubmissionStatus({versionId: s2.id, smokeStatus: 'passed', now: nowSeconds + 1});
      v1Id = s1.id;
      v2Id = s2.id;
    } finally {
      vps.close();
    }

    const arenaState = new arenaDb.Database(arenaSqlite);
    try {
      arenaState.upsertLocalAgent({
        versionId: v1Id,
        agentId: a1Id,
        slug: a1Slug,
        version: '1.0.0',
        mode: 'native',
        target: `${a1Slug}-1.0.0-v${v1Id}`,
        residency: 'hot',
        unpackedBytes: 1024,
        now: nowSeconds,
      });
      arenaState.upsertLocalAgent({
        versionId: v2Id,
        agentId: a2Id,
        slug: a2Slug,
        version: '1.0.0',
        mode: 'container',
        target: `localhost/arena-${a2Slug}-1.0.0-v${v2Id}`,
        residency: 'cold',
        unpackedBytes: 2048,
        now: nowSeconds,
      });
      // Inactive retired container entry whose slash-separated target would fail cold eviction
      // with ENOENT unless normalized to a flat target name.
      arenaState.upsertLocalAgent({
        versionId: 9999,
        agentId: a2Id,
        slug: a2Slug,
        version: '0.9.0',
        mode: 'container',
        target: `localhost/arena-${a2Slug}-0.9.0-v9999`,
        residency: 'cold',
        unpackedBytes: 200 * 1024 * 1024 * 1024,
        now: nowSeconds - 86_400,
      });
    } finally {
      arenaState.close();
    }

    const res = await verify.serveRestoredArena({
      vpsSqlitePath: vpsSqlite,
      arenaSqlitePath: arenaSqlite,
      workDir: tmpDir,
      port: 0,
      maxMatches: 1,
      matchDelayMillis: 0,
      turnDelayMillis: 0,
      log: () => {},
    });
    expect(res.mappedAgents).toBe(3);
    expect(res.matchesPlayed).toHaveLength(1);
    const {matchId: playedId, ladderId: playedLadderId} = res.matchesPlayed[0];
    expect(
      fs.existsSync(path.join(tmpDir, 'public', 'arena', 'ladders', playedLadderId,
        `${playedId}a.log.json`))
    ).toBe(true);
    expect(
      fs.existsSync(root('public', 'arena', 'ladders', playedLadderId, `${playedId}a.log.json`))
    ).toBe(false);

    const checkVps = new db.Database(vpsSqlite, {readOnly: true});
    const checkArena = new arenaDb.Database(arenaSqlite, {readOnly: true});
    try {
      const matchCount = (
        checkVps.db.prepare('SELECT COUNT(*) AS n FROM matches').get() as {n: number}
      ).n;
      expect(matchCount).toBe(1);
      expect(checkArena.getGlobalMatchCount()).toBe(1);
    } finally {
      checkVps.close();
      checkArena.close();
    }
  });

  test('prepareBaselineArenaRoot creates a paced baseline wrapper when turnDelayMillis > 0', () => {
    const tmpDir = makeTempDir('pkmn-verify-paced-');
    const arenaSqlite = path.join(tmpDir, 'arena.sqlite');
    const state = new arenaDb.Database(arenaSqlite);
    state.close();

    const prepared = verify.prepareBaselineArenaRoot(arenaSqlite, path.join(tmpDir, 'root'), 1000);
    try {
      const content = fs.readFileSync(prepared.baselineBin, 'utf8');
      expect(content).toContain('sleep 1');
      expect(fs.statSync(prepared.baselineBin).mode & 0o111).not.toBe(0);
    } finally {
      prepared.stateDb.close();
    }
  });
});
