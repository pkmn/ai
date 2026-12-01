import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import polka from 'polka';
import {afterEach, describe, expect, test} from 'vitest';

import * as db from '../db';
import * as serverArena from '../server/arena';
import {root} from '../static/util';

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
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('backups and verification', () => {
  test('systemd backup timer and service enforce schedule and inline verification', () => {
    const timer = fs.readFileSync(root('config', 'pkmn.ai-backup.timer'), 'utf8');
    const service = fs.readFileSync(root('config', 'pkmn.ai-backup.service'), 'utf8');

    expect(timer).toContain('OnCalendar=*-*-* 09:50:00 UTC');
    expect(service).toContain('/var/lib/pkmn/backups/.arena-$ts.sqlite');
    expect(service).toContain('PRAGMA quick_check;');
    expect(service).toContain('zstd -q -t "$tmp_zst"');
    expect(service).toContain('mv -f "$tmp_zst" "/var/lib/pkmn/backups/arena-$ts.sqlite.zst"');
    expect(service).toContain('-maxdepth 1 -name "arena-*.sqlite.zst" -mtime +30 -delete');
  });

  test('GET /api/arena/backup checks auth, 404s when empty, and streams newest', async () => {
    const tmpDir = makeTempDir('pkmn-api-backup-');
    const backupDir = path.join(tmpDir, 'backups');
    const publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(publicDir, {recursive: true});

    const database = new db.Database(':memory:');
    const secret = 'test-arena-secret-value';
    const srv = await startTestServer(database, backupDir, publicDir, secret);
    try {
      const unauth = await fetch(`${srv.baseUrl}/api/arena/backup`);
      expect(unauth.status).toBe(401);

      const empty = await fetch(`${srv.baseUrl}/api/arena/backup`, {
        headers: {authorization: `Bearer ${secret}`},
      });
      expect(empty.status).toBe(404);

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

      const res = await fetch(`${srv.baseUrl}/api/arena/backup`, {
        headers: {authorization: `Bearer ${secret}`},
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/zstd');
      expect(res.headers.get('x-backup-filename')).toBe('arena-20261201T095000Z.sqlite.zst');
      const expectedSha = crypto.createHash('sha256').update(newerPayload).digest('hex');
      expect(res.headers.get('x-content-sha256')).toBe(expectedSha);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(newerPayload)).toBe(true);
    } finally {
      await srv.close();
      database.close();
    }
  });
});
