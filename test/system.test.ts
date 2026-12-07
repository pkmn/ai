import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';

import polka from 'polka';

import {Database} from '../db';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as system from '../server/system';

describe('system telemetry parsers & TrafficTracker', () => {
  test('parses Linux /proc alongside Ubuntu update-notifier outputs', () => {
    const mem = system.parseProcMeminfo(
      'MemTotal:       8192000 kB\nMemFree:        1000000 kB\n' +
      'MemAvailable:   6000000 kB\nSwapTotal:      2048000 kB\nSwapFree:       1536000 kB\n'
    );
    expect(mem).toEqual({
      totalBytes: 8192000 * 1024,
      availableBytes: 6000000 * 1024,
      usedBytes: 2192000 * 1024,
      swapTotalBytes: 2048000 * 1024,
      swapUsedBytes: 512000 * 1024,
    });

    const dstats = system.parseProcDiskstats(
      '   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0\n' +
      ' 252       0 vda 100 0 2000 10 50 0 1000 5 0 250 15\n'
    );
    expect(dstats.has('loop0')).toBe(false);
    expect(system.pickRootLinuxDisk(dstats, '/dev/vda1 / ext4 rw 0 0\n')).toBe('vda');
    expect(dstats.get('vda')?.ioTicksMillis).toBe(250);

    const net = system.parseProcNetDev(
      'Inter-|   Receive\n' +
      '    lo: 999999 100 0 0 0 0 0 0 999999 100 0 0 0 0 0 0\n' +
      '  eth0: 123456 10 1 2 0 0 0 0 654321 20 0 3 0 0 0 0\n'
    );
    expect(net).toEqual({
      iface: 'eth0',
      rxBytes: 123456,
      rxErrors: 3,
      txBytes: 654321,
      txErrors: 3,
    });

    expect(system.parseProcNetTcpListening(
      '  sl  local_address rem_address   st\n   0: 0100007F:08AE 00000000:0000 0A\n',
      2222
    )).toBe(true);
    expect(system.parseProcNetTcpListening(
      '  sl  local_address rem_address   st\n   0: 0100007F:04D2 00000000:0000 0A\n',
      2222
    )).toBe(false);

    expect(system.parseUbuntuUpdates(
      '12 updates can be applied immediately.\n3 of these updates are standard security updates.\n',
      true,
      1000
    )).toEqual({pending: 12, security: 3, rebootRequired: true, checkedAt: 1000});
  });

  test('parses macOS vm_stat, swapusage, sysctl, iostat, netstat, diskutil, softwareupdate', () => {
    const vm = system.parseMacVmStat(
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' +
      'Pages wired down: 100.\nPages purgeable: 10.\n' +
      'Anonymous pages: 210.\nPages occupied by compressor: 50.\n'
    );
    expect(vm).toEqual({pageSize: 16384, usedBytes: 350 * 16384});

    const swap = system.parseMacSwapUsage(
      'total = 4096.00M  used = 1024.00M  free = 3072.00M  (encrypted)'
    );
    expect(swap).toEqual({
      swapTotalBytes: 4096 * 1024 * 1024,
      swapUsedBytes: 1024 * 1024 * 1024,
    });

    expect(system.parseMacSysctlMemory(
      'total = 3072.00M  used = 512.00M  free = 2560.00M  (encrypted)\n2\n'
    )).toEqual({
      swapTotalBytes: 3072 * 1024 * 1024,
      swapUsedBytes: 512 * 1024 * 1024,
      pressure: 'warning',
    });

    const io = system.parseMacIostat(
      '              disk0               disk4 \n' +
      '    KB/t xfrs   MB     KB/t xfrs   MB \n' +
      '   25.94 1000 25.50    64.00 200 12.25 \n'
    );
    expect(io.get('disk0')).toEqual({transfers: 1000, megabytes: 25.5});
    expect(io.get('disk4')).toEqual({transfers: 200, megabytes: 12.25});

    expect(system.parseDiskutilPhysicalDisk('   APFS Physical Store:       disk4s2\n')).toBe(
      'disk4'
    );

    const net = system.parseMacNetstat(
      'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\n' +
      'lo0 16384 <Link#1> 100 0 99999 100 0 99999 0\n' +
      'en0 1500 <Link#6> aa:bb:cc:dd:ee:ff 50 1 4000 60 2 5000 0\n',
      'en0'
    );
    expect(net).toEqual({
      iface: 'en0',
      rxBytes: 4000,
      txBytes: 5000,
      rxErrors: 1,
      txErrors: 2,
    });

    const updates = system.parseMacSoftwareUpdate(
      'Software Update found the following new or updated software:\n' +
      '* Label: macOS Sequoia 15.5-24F74\n\tTitle: macOS Sequoia 15.5, Action: restart\n',
      2000
    );
    expect(updates).toEqual({
      pending: 1,
      rebootRequired: true,
      checkedAt: 2000,
      summary: 'macOS Sequoia 15.5-24F74',
    });

    expect(system.parseMacSoftwareUpdate('No new software available.\n', 2100)).toEqual({
      pending: 0,
      rebootRequired: false,
      checkedAt: 2100,
    });

    expect(system.parseMacSoftwareUpdate(
      '* Label: Update A\n* Label: Update B\n* Label: Update C\n* Label: Update D\n',
      2200
    )).toEqual({
      pending: 4,
      rebootRequired: false,
      checkedAt: 2200,
      summary: 'Update A, Update B, Update C',
    });
  });

  test('TrafficTracker aggregates visitors, requests, error rates, latency', () => {
    let t = 1_760_000_000;
    const tracker = new system.TrafficTracker(() => t);
    tracker.record({status: 200, durationMillis: 10, ip: '1.1.1.1', pathname: '/arena/'});
    tracker.record({status: 200, durationMillis: 30, ip: '2.2.2.2', pathname: '/arena/'});
    tracker.record({status: 429, durationMillis: 5, ip: '2.2.2.2', pathname: '/api/battles.json'});
    tracker.record({status: 500, durationMillis: 50, ip: '3.3.3.3', pathname: '/projects/foo/'});
    // Internal Arena heartbeats & SSE latency should not skew site traffic stats.
    tracker.record({
      status: 200,
      durationMillis: 9999,
      ip: '127.0.0.1',
      pathname: '/api/arena/heartbeat',
      isInternalArena: true,
    });
    tracker.record({
      status: 200,
      durationMillis: 60000,
      ip: '4.4.4.4',
      pathname: '/api/battles/stream',
      isStream: true,
    });

    const snap = tracker.snapshot({battles: 3, tournaments: 1, admin: 1}, t);
    expect(snap.activeVisitors5m).toBe(3);
    expect(snap.requests1m).toBe(5);
    expect(snap.requests1h).toBe(5);
    expect(snap.errors4xx1h).toBe(1);
    expect(snap.rateLimited4291h).toBe(1);
    expect(snap.errors5xx1h).toBe(1);
    expect(snap.meanLatencyMillis).toBe(24);
    expect(snap.p95LatencyMillis).toBe(50);
    expect(snap.last5xx).toEqual({at: t, path: '/projects/foo/', status: 500});

    // Advance 6 minutes: 5m active visitors prune to 0, 1h totals stay intact.
    t += 360;
    const later = tracker.snapshot({battles: 0, tournaments: 0, admin: 0}, t);
    expect(later.activeVisitors5m).toBe(0);
    expect(later.requests1m).toBe(0);
    expect(later.requests1h).toBe(5);
  });

  test('schedule-aware backup scanning skips rescans until next scheduled window', async () => {
    const before = Math.floor(Date.UTC(2026, 10, 22, 9, 45, 0) / 1000);
    const windowPrev = Math.floor(Date.UTC(2026, 10, 21, 9, 50, 0) / 1000);
    const windowToday = Math.floor(Date.UTC(2026, 10, 22, 9, 50, 0) / 1000);
    const after = Math.floor(Date.UTC(2026, 10, 22, 9, 51, 0) / 1000);
    expect(system.latestScheduledWindowStart(before, 9, 50, true)).toBe(windowPrev);
    expect(system.latestScheduledWindowStart(after, 9, 50, true)).toBe(windowToday);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-sys-test-'));
    try {
      const backupDir = path.join(tmpDir, 'backups');
      fs.mkdirSync(backupDir, {recursive: true});
      const b1 = path.join(backupDir, 'arena-20261122T095100Z.sqlite.zst');
      fs.writeFileSync(b1, 'backup-1');
      fs.utimesSync(b1, after, after);

      let nowSec = after + 60;
      const vps = new system.VpsHostMonitor({
        dbPath: ':memory:',
        backupDir,
        now: () => nowSec,
      });
      const s1 = vps.sampleNow({
        sse: {battles: 0, tournaments: 0, admin: 0},
        arenaFaults24h: {matches: 0, faults: 0},
      });
      expect(s1.backups.lastBackupAt).toBe(after);
      expect(s1.backups.checkedAt).toBe(nowSec);

      // Even hours later (still before next day's 09:50 UTC), known-good backup skips rescanning.
      nowSec += 6 * 3600;
      const s2 = vps.sampleNow({
        sse: {battles: 0, tournaments: 0, admin: 0},
        arenaFaults24h: {matches: 0, faults: 0},
      });
      expect(s2.backups.checkedAt).toBe(s1.backups.checkedAt);

      // Cross tomorrow's 09:50 UTC window -> rescans because today's backup hasn't landed yet.
      nowSec = windowToday + 86400 + 60;
      const s3 = vps.sampleNow({
        sse: {battles: 0, tournaments: 0, admin: 0},
        arenaFaults24h: {matches: 0, faults: 0},
      });
      expect(s3.backups.checkedAt).toBe(nowSec);

      // ArenaHostMonitor reads separate archive-status.json + updates-status.json & suppresses
      // duplicate per-turn sends.
      const statusFile = path.join(tmpDir, 'archive-status.json');
      const updatesFile = path.join(tmpDir, 'updates-status.json');
      fs.writeFileSync(statusFile, JSON.stringify({
        completedAt: after,
        backupAt: after,
        backupBytes: 1234,
        gcsSyncedAt: after + 30,
        error: 'rsync failed',
        errorAt: after + 45,
      }));
      fs.writeFileSync(updatesFile, JSON.stringify({
        pending: 1,
        rebootRequired: true,
        checkedAt: after + 40,
        summary: 'macOS 15.5',
      }));
      let arenaNow = after + 120;
      const monitor = new system.ArenaHostMonitor({
        stateDbPath: ':memory:',
        getOutboxCount: () => 0,
        isArchiveMounted: () => false,
        archiveStatusPath: statusFile,
        updatesStatusPath: updatesFile,
        requireGcsSync: true,
        now: () => arenaNow,
      });
      await monitor.refreshFast();
      const first = await monitor.takePendingSnapshot();
      expect(first?.updates?.pending).toBe(1);
      expect(first?.backups.lastArchiveUploadAt).toBe(after + 30);
      expect(first?.backups.archiveError).toBe('rsync failed');
      expect(first?.backups.archiveErrorAt).toBe(after + 45);

      // Failed heartbeat does not mark revision sent -> retries on next takePendingSnapshot.
      monitor.recordHeartbeatRtt(50, false, 'timeout');
      expect(await monitor.takePendingSnapshot()).toBeDefined();

      // Recovery (false -> true) triggers one follow-up send with the recovered RTT, then settles.
      monitor.recordHeartbeatRtt(22, true);
      expect((await monitor.takePendingSnapshot())?.network.internal?.rttMillis).toBe(22);

      // Subsequent steady-state heartbeat (true -> true) omits redundant system blob.
      monitor.recordHeartbeatRtt(20, true);
      expect(await monitor.takePendingSnapshot()).toBeUndefined();

      // After 60s during a long match, takePendingSnapshot refreshes all fast probes (~11ms warm
      // on macOS, skipping one-time diskutil/route discovery) including real RAM, swap & pressure.
      arenaNow += 65;
      const refreshed = await monitor.takePendingSnapshot();
      expect(refreshed?.collectedAt).toBe(arenaNow);
      expect(refreshed?.memory.usedBytes).toBeGreaterThan(0);
      expect(refreshed?.memory.swapTotalBytes).toBeGreaterThanOrEqual(0);
      expect(
        process.platform !== 'darwin' ||
        ['normal', 'warning', 'critical'].includes(refreshed?.memory.pressure ?? '')
      ).toBe(true);
      monitor.recordHeartbeatRtt(21, true);
      expect(await monitor.takePendingSnapshot()).toBeUndefined();

      // New error state marks revision dirty again.
      arenaNow += 5;
      monitor.recordDaemonErrors(1);
      expect((await monitor.takePendingSnapshot())?.daemonErrors).toBe(1);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('ArenaHostMonitor falls back to legacy gcsSyncedAt when vpsGcsSyncedAt is absent',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-vps-gcs-legacy-'));
      try {
        const statusFile = path.join(tmpDir, 'archive-status.json');
        const now = Math.floor(Date.UTC(2026, 11, 1, 10, 5, 0) / 1000);
        fs.writeFileSync(statusFile, JSON.stringify({
          completedAt: now - 60,
          backupAt: now - 90,
          vpsBackupAt: now - 80,
          gcsSyncedAt: now - 60,
        }));
        const monitor = new system.ArenaHostMonitor({
          stateDbPath: ':memory:',
          getOutboxCount: () => 0,
          isArchiveMounted: () => false,
          archiveStatusPath: statusFile,
          requireGcsSync: true,
          now: () => now,
        });
        await monitor.refreshFast();
        const legacy = monitor.getSnapshot();
        expect(legacy?.backups.lastArchiveUploadAt).toBe(now - 60);
        expect(legacy?.vpsBackup?.lastArchiveUploadAt).toBe(now - 60);
        expect(legacy?.vpsBackup?.archiveError).toBeUndefined();
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

  test('ArenaHostMonitor keeps explicit vpsGcsSyncedAt independent from Arena backups',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-vps-gcs-split-'));
      try {
        const statusFile = path.join(tmpDir, 'archive-status.json');
        const now = Math.floor(Date.UTC(2026, 11, 1, 10, 5, 0) / 1000);
        fs.writeFileSync(statusFile, JSON.stringify({
          completedAt: now,
          backupAt: now - 10,
          gcsSyncedAt: now - 5,
          vpsGcsSyncedAt: now - 86_400,
          vpsError: 'GET /api/arena/backup returned 404',
          vpsErrorAt: now - 3,
        }));
        const monitor = new system.ArenaHostMonitor({
          stateDbPath: ':memory:',
          getOutboxCount: () => 0,
          isArchiveMounted: () => false,
          archiveStatusPath: statusFile,
          requireGcsSync: true,
          now: () => now,
        });
        await monitor.refreshFast();
        const split = monitor.getSnapshot();
        expect(split?.backups.lastArchiveUploadAt).toBe(now - 5);
        expect(split?.backups.archiveError).toBeUndefined();
        expect(split?.vpsBackup).toEqual({
          lastArchiveUploadAt: now - 86_400,
          archiveError: 'GET /api/arena/backup returned 404',
          archiveErrorAt: now - 3,
        });
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

  test('ArenaHostMonitor ignores legacy gcsSyncedAt fallback when vpsError is set', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-vps-gcs-err-'));
    try {
      const statusFile = path.join(tmpDir, 'archive-status.json');
      const now = Math.floor(Date.UTC(2026, 11, 1, 10, 5, 0) / 1000);
      fs.writeFileSync(statusFile, JSON.stringify({
        completedAt: now,
        backupAt: now - 10,
        vpsBackupAt: now - 86_400,
        gcsSyncedAt: now - 5,
        vpsError: 'GCS sync did not upload vps/arena.sqlite.zst',
        vpsErrorAt: now - 2,
      }));
      const monitor = new system.ArenaHostMonitor({
        stateDbPath: ':memory:',
        getOutboxCount: () => 0,
        isArchiveMounted: () => false,
        archiveStatusPath: statusFile,
        requireGcsSync: true,
        now: () => now,
      });
      const snap = await monitor.refreshFast(false);
      expect(snap.backups.lastArchiveUploadAt).toBe(now - 5);
      expect(snap.vpsBackup).toEqual({
        archiveError: 'GCS sync did not upload vps/arena.sqlite.zst',
        archiveErrorAt: now - 2,
      });
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('ArenaHostMonitor reloads audit-status.json when file mtime changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-audit-mon-'));
    try {
      const stateDbPath = path.join(tmpDir, 'arena.sqlite');
      const auditStatusPath = path.join(tmpDir, 'audit-status.json');
      fs.writeFileSync(stateDbPath, 'sqlite');
      let now = 1_760_000_000;
      const monitor = new system.ArenaHostMonitor({
        stateDbPath,
        getOutboxCount: () => 0,
        isArchiveMounted: () => false,
        archiveStatusPath: path.join(tmpDir, 'archive-status.json'),
        updatesStatusPath: path.join(tmpDir, 'updates-status.json'),
        auditStatusPath,
        now: () => now,
      });

      const before = await monitor.refreshFast(false);
      expect(before.audit).toBeUndefined();

      fs.writeFileSync(
        auditStatusPath,
        JSON.stringify({
          completedAt: now,
          gamesScanned: 120,
          flags: [],
        })
      );
      now += 65;
      const clean = await monitor.refreshFast(false);
      expect(clean.audit).toEqual({completedAt: 1_760_000_000, gamesScanned: 120, flags: []});

      fs.writeFileSync(
        auditStatusPath,
        JSON.stringify({
          completedAt: now,
          gamesScanned: 240,
          flags: [{
            versionId: 9,
            slug: 'shady',
            version: '1.0.0',
            ladderId: 'gen1ou20261109',
            severity: 'high',
            summary: 'telemetry anomaly',
            games: 24,
          }],
        })
      );
      const bumped = new Date(Date.now() + 2000);
      fs.utimesSync(auditStatusPath, bumped, bumped);
      now += 65;
      const flagged = await monitor.refreshFast(false);
      expect(flagged.audit?.flags).toHaveLength(1);
      expect(flagged.audit?.flags[0].slug).toBe('shady');
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('Database.getRecentFaultSummary counts faulted matches within the 24h window', () => {
    const now = 1_760_000_000;
    const db = new Database(':memory:', {now});
    try {
      db.syncLadders(undefined, now);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      expect(db.getRecentFaultSummary(now)).toEqual({matches: 0, faults: 0});

      db.syncProjectsFromYaml(
        '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n' +
          '- name: Beta\n  slug: beta\n  arena:\n    owner: {github: b1, smogon: b1}\n',
        undefined,
        now
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], now);
      db.setAgentLadders(beta.id, ['rby'], now);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: now + 1});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: now + 1});
      const baseMatch = {
        ladderId: 'gen1ou20261109',
        p1VersionId: va.id,
        p2VersionId: vb.id,
        seed: '1,2,3,4',
        game1Outcome: 'W' as const,
        game2Outcome: 'L' as const,
        category: 'WL' as const,
        game1Turns: 10,
        game2Turns: 10,
        p1Game1PeakRam: 20,
        p1Game2PeakRam: 20,
        p2Game1PeakRam: 20,
        p2Game2PeakRam: 20,
        p1Game1InitMillis: 10,
        p1Game2InitMillis: 10,
        p2Game1InitMillis: 10,
        p2Game2InitMillis: 10,
        p1Game1MeanTurnMillis: 10,
        p1Game2MeanTurnMillis: 10,
        p2Game1MeanTurnMillis: 10,
        p2Game2MeanTurnMillis: 10,
        p1Game1BankSeconds: 100,
        p1Game2BankSeconds: 100,
        p2Game1BankSeconds: 100,
        p2Game2BankSeconds: 100,
      };
      // 1. Clean match inside 24h window.
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'm-clean',
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          completedAt: now - 3600,
        },
      });
      // 2. Faulted match (timeout) inside 24h window.
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'm-fault',
          game1EndReason: 'timeout',
          game2EndReason: 'normal',
          completedAt: now - 1800,
        },
      });
      // 3. Faulted match (crash) outside 24h window (25h ago) must be excluded.
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'm-old-fault',
          game1EndReason: 'crash',
          game2EndReason: 'normal',
          completedAt: now - 25 * 3600,
        },
      });
      expect(db.getRecentFaultSummary(now)).toEqual({matches: 2, faults: 1});
    } finally {
      db.close();
    }
  });

  test('arena heartbeat ingests system telemetry without leaking to /api/live.json', async () => {
    const now = 1_760_000_000;
    const db = new Database(':memory:');
    db.syncLadders(undefined, now);
    const authHandler = new auth.Auth({
      config: {sessionSecret: 'test-system-secret'},
      db,
    });
    const app = polka();
    let hbSeen = 0;
    const arenaHandle = arena.register(app, {
      db,
      auth: authHandler,
      arenaSecret: 'test-arena-secret',
      now: () => now,
      onHeartbeat: () => {
        hbSeen++;
      },
    });
    const server = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as {port: number};
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const GIB = 1024 ** 3;
      const arenaSys: system.ArenaSystemInfo = {
        collectedAt: now,
        hostname: 'arena-mini',
        platform: 'Darwin 24.6.0 (arm64)',
        nodeVersion: 'v22.21.0',
        load: {
          load1: 1.5,
          load5: 1.4,
          load15: 1.2,
          cpus: 14,
          uptimeSeconds: 86400,
          processUptimeSeconds: 3600,
        },
        memory: {
          totalBytes: 64 * GIB,
          usedBytes: 16 * GIB,
          availableBytes: 48 * GIB,
          swapTotalBytes: 0,
          swapUsedBytes: 0,
          processRssBytes: 96 * 1024 * 1024,
          pressure: 'normal',
        },
        disks: [{mount: '/Volumes/Archive', label: 'Archive', mounted: true}],
        network: {
          internal: {target: 'VPS tunnel', ok: true, rttMillis: 15, checkedAt: now},
        },
        backups: {lastBackupAt: now - 3600, checkedAt: now},
        outboxPending: 0,
        daemonErrors: 0,
      };

      const res = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-arena-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({idle: true, system: arenaSys}),
      });
      expect(res.status).toBe(200);
      expect(hbSeen).toBe(1);
      expect(arenaHandle.getState().lastHeartbeatAt).toBe(now);
      expect(arenaHandle.getState().arenaSystem?.hostname).toBe('arena-mini');

      const liveText = await (await fetch(`${baseUrl}/api/live.json`)).text();
      expect(liveText).not.toContain('arena-mini');
      expect(liveText).not.toContain('/Volumes/Archive');

      const activeRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-arena-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          matchId: 'm-live-sys-1',
          ladderId: 'gen9randombattle20261109',
          ladderName: 'RAND',
          format: 'gen9randombattle',
          game: 1,
          turn: 3,
          heartbeatSeq: 1,
          turnStartedAt: now,
          turnBudgetSeconds: 60,
          incrementSeconds: 5,
          p1: {
            slug: 'alpha',
            name: 'Alpha',
            version: '1.0',
            bankSeconds: 150,
            lastTurnMillis: 120,
            meanTurnMillis: 120,
            ram: 64,
          },
          p2: {
            slug: 'beta',
            name: 'Beta',
            version: '1.0',
            bankSeconds: 150,
            lastTurnMillis: 110,
            meanTurnMillis: 110,
            ram: 64,
          },
          system: {...arenaSys, hostname: 'arena-mini-active'},
        }),
      });
      expect(activeRes.status).toBe(200);
      expect(arenaHandle.getState().arenaSystem?.hostname).toBe('arena-mini-active');

      const activeLiveText = await (await fetch(`${baseUrl}/api/live.json`)).text();
      expect(activeLiveText).toContain('m-live-sys-1');
      expect(activeLiveText).not.toContain('arena-mini-active');
      expect(activeLiveText).not.toContain('/Volumes/Archive');
      expect(activeLiveText).not.toContain('"system"');
    } finally {
      arenaHandle.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
    }
  });

  test('TrafficTracker excludes diagnostic SSE streams from latency metrics', async () => {
    const tracker = new system.TrafficTracker(() => 1_760_000_000);
    const app = polka();
    app.use(tracker.middleware());
    app.get('/api/account/diagnostic/stream', (_req, res) => {
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end(': ok\n\n');
    });
    app.get('/auth/discord/validate', (_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const srv = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as {port: number};
    try {
      await fetch(`http://127.0.0.1:${addr.port}/api/account/diagnostic/stream`);
      await fetch(`http://127.0.0.1:${addr.port}/auth/discord/validate`);
      const snap = tracker.snapshot({battles: 0, tournaments: 0, admin: 0}, 1_760_000_000);
      expect(snap.requests1m).toBe(1);
      expect(snap.meanLatencyMillis).toBeUndefined();
      expect(snap.p95LatencyMillis).toBeUndefined();
      expect(snap.activeVisitors5m).toBe(0);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  test('VpsHostMonitor probes loopback TLS cert when PEM file is unreadable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-tls-probe-'));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    childProcess.execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '45', '-subj', '/CN=pkmn.ai',
    ], {stdio: 'ignore'});
    const tlsSrv = tls.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    }, socket => {
      socket.end();
    });
    await new Promise<void>(resolve => tlsSrv.listen(0, '127.0.0.1', resolve));
    const addr = tlsSrv.address() as {port: number};
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const monitor = new system.VpsHostMonitor({
        dbPath: ':memory:',
        tlsCertPath: path.join(dir, 'missing-fullchain.pem'),
        tlsProbe: {host: '127.0.0.1', port: addr.port, servername: 'pkmn.ai'},
        now: () => nowSec,
      });
      const cert = await monitor.refreshTlsCert();
      expect(cert).toBeDefined();
      expect(cert!.daysRemaining).toBeGreaterThanOrEqual(43);
      expect(cert!.daysRemaining).toBeLessThanOrEqual(45);
      const sample = monitor.sampleNow({
        sse: {battles: 0, tournaments: 0, admin: 0},
        arenaFaults24h: {matches: 0, faults: 0},
      });
      expect(sample.tlsCert?.expiresAt).toBe(cert!.expiresAt);
    } finally {
      await new Promise<void>(resolve => tlsSrv.close(() => resolve()));
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('advanceLinuxDiskRates preserves rates during sub-500ms bursts', () => {
    const diskState: system.LinuxDiskRateState = {};
    const s0: system.ProcDiskSample = {
      name: 'sda',
      readsCompleted: 100,
      sectorsRead: 1000,
      writesCompleted: 50,
      sectorsWritten: 500,
      ioTicksMillis: 100,
    };
    expect(system.advanceLinuxDiskRates(diskState, s0, 1000)).toBeUndefined();
    const s1: system.ProcDiskSample = {
      name: 'sda',
      readsCompleted: 110,
      sectorsRead: 1020,
      writesCompleted: 55,
      sectorsWritten: 510,
      ioTicksMillis: 200,
    };
    const r1 = system.advanceLinuxDiskRates(diskState, s1, 2000);
    expect(r1).toEqual({
      readBytesPerSecond: 10240,
      writeBytesPerSecond: 5120,
      iops: 15,
      busyPct: 10,
    });
    // Burst sample 50ms later must preserve previous rates and baseline timestamp.
    const rBurst = system.advanceLinuxDiskRates(diskState, s1, 2050);
    expect(rBurst).toEqual(r1);
    expect(diskState.prev?.atMillis).toBe(2000);

    const netState: system.NetRateState = {};
    expect(
      system.advanceNetRates(netState, {
        iface: 'eth0', rxBytes: 1000, txBytes: 500, rxErrors: 0, txErrors: 0,
      }, 1000)
    ).toBeUndefined();
    const nr1 = system.advanceNetRates(netState, {
      iface: 'eth0', rxBytes: 3000, txBytes: 1500, rxErrors: 0, txErrors: 0,
    }, 2000);
    expect(nr1).toEqual({rxBytesPerSecond: 2000, txBytesPerSecond: 1000});
    expect(
      system.advanceNetRates(netState, {
        iface: 'eth0', rxBytes: 3000, txBytes: 1500, rxErrors: 0, txErrors: 0,
      }, 2050)
    ).toEqual(nr1);
    expect(netState.prev?.atMillis).toBe(2000);
  });

  test('ArenaHostMonitor rescans when updates-status.json arrives after archive-status.json',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-upd-'));
      try {
        const statusFile = path.join(tmpDir, 'archive-status.json');
        const updatesFile = path.join(tmpDir, 'updates-status.json');
        const windowStart = Math.floor(Date.UTC(2026, 4, 10, 10, 0, 0) / 1000);
        // Archive finishes first; updates-status.json still carries yesterday's timestamp.
        fs.writeFileSync(statusFile, JSON.stringify({
          completedAt: windowStart + 30,
          backupAt: windowStart + 30,
          backupBytes: 2048,
          gcsSyncedAt: windowStart + 60,
        }));
        fs.writeFileSync(updatesFile, JSON.stringify({
          pending: 0,
          rebootRequired: false,
          checkedAt: windowStart - 86400,
        }));
        let nowSec = windowStart + 90;
        const monitor = new system.ArenaHostMonitor({
          stateDbPath: ':memory:',
          getOutboxCount: () => 0,
          isArchiveMounted: () => false,
          archiveStatusPath: statusFile,
          updatesStatusPath: updatesFile,
          requireGcsSync: true,
          now: () => nowSec,
        });
        await monitor.refreshFast();
        expect(monitor.getSnapshot()?.updates?.pending).toBe(0);

        // Maintenance finishes softwareupdate 10s later; next maybeRefresh after retry interval
        // must pick up the new updates-status.json instead of waiting 24h.
        fs.writeFileSync(updatesFile, JSON.stringify({
          pending: 2,
          rebootRequired: true,
          checkedAt: windowStart + 100,
          summary: 'macOS 15.6',
        }));
        nowSec = windowStart + 90 + 360;
        await monitor.maybeRefresh();
        expect(monitor.getSnapshot()?.updates?.pending).toBe(2);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

  test('ArenaHostMonitor rescans when vpsBackup arrives after initial backup scan', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-vps-rescan-'));
    try {
      const statusFile = path.join(tmpDir, 'archive-status.json');
      const updatesFile = path.join(tmpDir, 'updates-status.json');
      const windowStart = Math.floor(Date.UTC(2026, 4, 10, 10, 0, 0) / 1000);
      fs.writeFileSync(statusFile, JSON.stringify({
        completedAt: windowStart + 30,
        backupAt: windowStart + 30,
        backupBytes: 2048,
        gcsSyncedAt: windowStart + 60,
      }));
      fs.writeFileSync(updatesFile, JSON.stringify({
        pending: 0,
        rebootRequired: false,
        checkedAt: windowStart + 60,
      }));
      let nowSec = windowStart + 90;
      const monitor = new system.ArenaHostMonitor({
        stateDbPath: ':memory:',
        getOutboxCount: () => 0,
        isArchiveMounted: () => false,
        archiveStatusPath: statusFile,
        updatesStatusPath: updatesFile,
        requireGcsSync: true,
        now: () => nowSec,
      });
      await monitor.refreshFast();
      expect(monitor.getSnapshot()?.vpsBackup).toBeUndefined();

      fs.writeFileSync(statusFile, JSON.stringify({
        completedAt: windowStart + 120,
        backupAt: windowStart + 30,
        backupBytes: 2048,
        gcsSyncedAt: windowStart + 60,
        vpsBackupAt: windowStart + 100,
        vpsGcsSyncedAt: windowStart + 120,
      }));
      nowSec = windowStart + 90 + 360;
      await monitor.maybeRefresh();
      expect(monitor.getSnapshot()?.vpsBackup?.lastArchiveUploadAt).toBe(windowStart + 120);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('ArenaHostMonitor treats ARENA_GCS_SYNC=0 as disabled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-arena-gcs-zero-'));
    const prevEnv = process.env.ARENA_GCS_SYNC;
    process.env.ARENA_GCS_SYNC = '0';
    try {
      const statusFile = path.join(tmpDir, 'archive-status.json');
      const updatesFile = path.join(tmpDir, 'updates-status.json');
      const windowStart = Math.floor(Date.UTC(2026, 4, 10, 10, 0, 0) / 1000);
      fs.writeFileSync(statusFile, JSON.stringify({
        completedAt: windowStart + 30,
        backupAt: windowStart + 30,
        backupBytes: 2048,
      }));
      fs.writeFileSync(updatesFile, JSON.stringify({
        pending: 0,
        rebootRequired: false,
        checkedAt: windowStart + 60,
      }));
      let nowSec = windowStart + 90;
      const monitor = new system.ArenaHostMonitor({
        stateDbPath: ':memory:',
        getOutboxCount: () => 0,
        isArchiveMounted: () => false,
        archiveStatusPath: statusFile,
        updatesStatusPath: updatesFile,
        now: () => nowSec,
      });
      await monitor.refreshFast();
      const checkedBefore = monitor.getSnapshot()?.backups.checkedAt;
      // Without GCS sync required, a fresh backup + updates skips rescanning until next window.
      nowSec = windowStart + 90 + 600;
      await monitor.maybeRefresh();
      expect(monitor.getSnapshot()?.backups.checkedAt).toBe(checkedBefore);
    } finally {
      if (prevEnv === undefined) delete process.env.ARENA_GCS_SYNC;
      else process.env.ARENA_GCS_SYNC = prevEnv;
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('readPoolSyncStatus reads vgc.bot, pkmn/teams metadata', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-pools-sys-'));
    try {
      const vgcDir = path.join(tmpDir, 'vgc.bot', 'gen9championsvgc2026regmc');
      fs.mkdirSync(vgcDir, {recursive: true});
      fs.writeFileSync(path.join(vgcDir, '.cursor.json'), JSON.stringify({
        updatedAt: '2026-12-07T01:00:00Z',
        exportedTeamsCount: 2853,
        liveTeamsCount: 4,
        lastDay: '2026-12-06',
        lastBattleId: 1064540,
      }));
      const livePath = path.join(tmpDir, 'vgc.bot', 'live-state-gen9championsvgc2026regmc.json');
      fs.writeFileSync(livePath, JSON.stringify({lastBattleId: 1066866}));
      const liveTime = new Date('2026-12-07T03:00:00Z');
      fs.utimesSync(livePath, liveTime, liveTime);

      const teamsGit = path.join(tmpDir, 'pkmn', 'teams', '.git', 'refs', 'heads');
      fs.mkdirSync(teamsGit, {recursive: true});
      const headPath = path.join(tmpDir, 'pkmn', 'teams', '.git', 'HEAD');
      fs.writeFileSync(headPath, 'ref: refs/heads/main\n');
      const headTime = new Date('2026-12-07T01:00:00Z');
      fs.utimesSync(headPath, headTime, headTime);
      fs.writeFileSync(path.join(teamsGit, 'main'), 'abcdef1234567890abcdef1234567890abcdef12\n');
      const fetchHead = path.join(tmpDir, 'pkmn', 'teams', '.git', 'FETCH_HEAD');
      fs.writeFileSync(fetchHead, '');
      const fetchTime = new Date('2026-12-07T02:00:00Z');
      fs.utimesSync(fetchHead, fetchTime, fetchTime);

      const res = system.readPoolSyncStatus(tmpDir);
      expect(res?.vgcBot).toEqual({
        format: 'gen9championsvgc2026regmc',
        updatedAt: Math.floor(liveTime.getTime() / 1000),
        teams: 2853,
        liveTeams: 4,
        lastDay: '2026-12-06',
        lastBattleId: 1066866,
      });
      expect(res?.pkmnTeams).toEqual({
        updatedAt: Math.floor(fetchTime.getTime() / 1000),
        commit: 'abcdef1',
      });
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('VpsHostMonitor caches readPoolSyncStatus across rapid samples', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-pools-ttl-'));
    try {
      const dbPath = path.join(tmpDir, 'arena.sqlite');
      fs.writeFileSync(dbPath, '');
      const vgcDir = path.join(tmpDir, 'vgc.bot', 'gen9championsvgc2026regmc');
      fs.mkdirSync(vgcDir, {recursive: true});
      const cursorPath = path.join(vgcDir, '.cursor.json');
      fs.writeFileSync(cursorPath, JSON.stringify({
        updatedAt: '2026-12-07T01:00:00Z',
        exportedTeamsCount: 100,
      }));
      let now = 1_760_000_000;
      const mon = new system.VpsHostMonitor({
        dbPath,
        backupDir: path.join(tmpDir, 'backups'),
        poolsDir: tmpDir,
        tlsCertPath: path.join(tmpDir, 'missing.pem'),
        now: () => now,
      });
      const input = {
        sse: {battles: 0, live: 0, tournaments: 0, admin: 0},
        arenaFaults24h: {matches: 0, faults: 0},
      };
      expect(mon.sampleNow(input).pools?.vgcBot?.teams).toBe(100);
      fs.writeFileSync(cursorPath, JSON.stringify({
        updatedAt: '2026-12-07T02:00:00Z',
        exportedTeamsCount: 200,
      }));
      // Within 60s window, cached snapshot is returned without re-reading disk
      now += 15;
      expect(mon.sampleNow(input).pools?.vgcBot?.teams).toBe(100);
      // After 60s, pool status refreshes
      now += 50;
      expect(mon.sampleNow(input).pools?.vgcBot?.teams).toBe(200);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});
