import type * as db from '../../db';
import {formatAge} from '../../static/ui/admin-format';
import * as util from '../../static/util';
import * as arena from '../arena';
import type * as system from '../system';
import * as ui from '../ui';

import {AdminLiveBattle, AdminSystemSnapshot} from './snapshot';

const BACKUP_STALE_SECONDS = 26 * 3600;
const ARCHIVE_STALE_SECONDS = 36 * 3600;
const HEARTBEAT_STALE_SECONDS = 15 * 60;
const DISK_WARN_PCT = 80;
const DISK_CRIT_PCT = 90;
const TLS_WARN_DAYS = 30;
const TLS_CRIT_DAYS = 14;
const INTERNAL_RTT_WARN_MILLIS = 250;
const EXTERNAL_RTT_WARN_MILLIS = 500;
const P95_WARN_MILLIS = 200;
const P95_CRIT_MILLIS = 500;
const FAULT_RATE_WARN_PCT = 5;
const FAULT_RATE_CRIT_PCT = 15;
const RATE_LIMIT_WARN_COUNT = 10;
const SWAP_WARN_BYTES = 1024 ** 3;
const REPO_COMMIT_URL = 'https://github.com/pkmn/ai/commit/';

function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TiB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
  return `${bytes} B`;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 ** 2) return `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${bytesPerSec} B/s`;
}

export function formatFaultCounts(
  crashes: number,
  timeouts: number,
  ooms: number,
  invalidChoices = 0
): string[] {
  const out: string[] = [];
  if (crashes > 0) out.push(`${crashes} ${crashes === 1 ? 'crash' : 'crashes'}`);
  if (timeouts > 0) out.push(`${timeouts} ${timeouts === 1 ? 'timeout' : 'timeouts'}`);
  if (ooms > 0) out.push(`${ooms} ${ooms === 1 ? 'OOM' : 'OOMs'}`);
  if (invalidChoices > 0) out.push(`${invalidChoices} invalid choice`);
  return out;
}

export function totalProtocolErrors(e: db.AdminEntryView): number {
  return e.invalidCantMove + e.invalidCantSwitch + e.invalidTarget + e.invalidOther;
}

export function formatEntryFaultTooltip(e: db.AdminEntryView): string | undefined {
  const gameParts: string[] = [];
  if (e.crashes > 0) gameParts.push(`Crashes: ${e.crashes}`);
  if (e.timeouts > 0) gameParts.push(`Timeouts: ${e.timeouts}`);
  if (e.ooms > 0) gameParts.push(`OOMs: ${e.ooms}`);
  if (e.invalidChoices > 0) gameParts.push(`Invalid choice: ${e.invalidChoices}`);
  const protoParts: string[] = [];
  if (e.invalidCantMove > 0) protoParts.push(`Can't move: ${e.invalidCantMove}`);
  if (e.invalidCantSwitch > 0) protoParts.push(`Can't switch: ${e.invalidCantSwitch}`);
  if (e.invalidTarget > 0) protoParts.push(`Invalid target: ${e.invalidTarget}`);
  if (e.invalidOther > 0) protoParts.push(`Other invalid: ${e.invalidOther}`);
  if (e.unavailableChoices > 0) {
    protoParts.push(`Unavailable choices (info): ${e.unavailableChoices}`);
  }
  const sections: string[] = [];
  if (gameParts.length > 0) sections.push(`Game faults — ${gameParts.join(' · ')}`);
  if (protoParts.length > 0) sections.push(`Protocol errors — ${protoParts.join(' · ')}`);
  return sections.length > 0 ? sections.join('\n') : undefined;
}

function diskPct(d: system.DiskMetrics): number | undefined {
  if (!d.mounted || !d.totalBytes || d.totalBytes <= 0 || d.usedBytes === undefined) {
    return undefined;
  }
  return Math.round((d.usedBytes / d.totalBytes) * 100);
}

function renderDiskRow(d: system.DiskMetrics): util.Child {
  const isRoot = d.mount === '/';
  const prefix = isRoot ? undefined : d.label;
  if (!d.mounted) {
    return (
      <span className='sys-line' title={d.mount}>
        {prefix && <>{prefix} </>}
        <span className='no'>UNMOUNTED</span>
      </span>
    );
  }
  const pct = diskPct(d);
  const pctClass = pct !== undefined && pct >= DISK_CRIT_PCT
    ? 'no'
    : pct !== undefined && pct >= DISK_WARN_PCT ? 'warn' : undefined;
  const totalIo = d.readBytesPerSecond !== undefined && d.writeBytesPerSecond !== undefined
    ? d.readBytesPerSecond + d.writeBytesPerSecond
    : d.ioBytesPerSecond;
  const ioParts: string[] = [];
  if (totalIo !== undefined) ioParts.push(formatRate(totalIo));
  if (d.iops !== undefined) ioParts.push(`${d.iops} IOPS`);
  const busyHigh = d.busyPct !== undefined && d.busyPct >= 80;
  const tipParts: string[] = [d.mount];
  if (d.readBytesPerSecond !== undefined && d.writeBytesPerSecond !== undefined) {
    tipParts.push(`R ${formatRate(d.readBytesPerSecond)} · W ${formatRate(d.writeBytesPerSecond)}`);
  }
  if (d.busyPct !== undefined) tipParts.push(`${d.busyPct}% busy`);
  return (
    <span className='sys-line' title={tipParts.join(' · ')}>
      {prefix && <><span className='muted'>{prefix}</span>{' '}</>}
      {d.usedBytes !== undefined && d.totalBytes !== undefined ? (
        <span className={pctClass}>
          {formatBytes(d.usedBytes)} / {formatBytes(d.totalBytes)} ({pct}%)
        </span>
      ) : (
        <span className='muted'>mounted</span>
      )}
      {ioParts.length > 0 && (
        <> · <span className={busyHigh ? 'warn' : 'muted'}>{ioParts.join(' · ')}</span></>
      )}
    </span>
  );
}

function renderMemoryRow(mem: system.MemoryMetrics): util.Child {
  const pct = mem.totalBytes > 0 ? Math.round((mem.usedBytes / mem.totalBytes) * 100) : 0;
  const memClass = pct >= 90 ? 'no' : pct >= 80 ? 'warn' : undefined;
  const swapPct = mem.swapTotalBytes > 0
    ? Math.round((mem.swapUsedBytes / mem.swapTotalBytes) * 100)
    : 0;
  const swapClass = swapPct >= 75 || mem.swapUsedBytes >= SWAP_WARN_BYTES ? 'warn' : 'muted';
  const abnormalPressure = mem.pressure === 'warning' || mem.pressure === 'critical';
  return (
    <>
      <span className={memClass}>
        {formatBytes(mem.usedBytes)} / {formatBytes(mem.totalBytes)} ({pct}%)
      </span>
      {' · '}
      <span className={swapClass}>
        Swap {formatBytes(mem.swapUsedBytes)} / {formatBytes(mem.swapTotalBytes)}
      </span>
      {' · '}
      <span className='muted'>RSS {formatBytes(mem.processRssBytes)}</span>
      {abnormalPressure && (
        <>
          {' · '}
          <span className={mem.pressure === 'critical' ? 'no' : 'warn'}>
            pressure {mem.pressure}
          </span>
        </>
      )}
    </>
  );
}

function renderUpdatesRow(updates: system.UpdateStatus | undefined): util.Child {
  if (!updates) return <span className='muted'>unavailable</span>;
  const hasSec = (updates.security ?? 0) > 0;
  const countClass = hasSec ? 'no' : updates.pending > 0 ? 'warn' : 'yes';
  const titleParts: util.LocalizedTitlePart[] = [{prefix: 'Checked ', epoch: updates.checkedAt}];
  if (updates.summary) titleParts.push(updates.summary);
  const titleAttrs = util.localizedTitle(titleParts);
  return (
    <>
      <span className={countClass} {...titleAttrs}>
        {updates.pending === 0
          ? 'None'
          : `${updates.pending} pending${hasSec ? ` (${updates.security} security)` : ''}`}
      </span>
      {updates.rebootRequired && (
        <> · <span className='no'>Reboot required</span></>
      )}
    </>
  );
}

function renderProbeBadge(
  probe: system.NetworkProbe | undefined,
  fallback: string,
  warnRttMillis: number
): util.Child {
  if (!probe) return <span className='muted'>{fallback}</span>;
  if (probe.ok) {
    const slow = probe.rttMillis !== undefined && probe.rttMillis > warnRttMillis;
    const titleAttrs = util.localizedTitle([{prefix: 'Checked ', epoch: probe.checkedAt}]);
    return (
      <span className={slow ? 'warn' : 'yes'} {...titleAttrs}>
        {probe.target}
        {probe.rttMillis !== undefined ? ` ${probe.rttMillis}ms` : ' ok'}
      </span>
    );
  }
  const titleParts: util.LocalizedTitlePart[] = [];
  if (probe.error) titleParts.push(probe.error);
  titleParts.push({prefix: 'Checked ', epoch: probe.checkedAt});
  return (
    <span className='no' {...util.localizedTitle(titleParts)}>
      {probe.target} {probe.error ?? 'down'}
    </span>
  );
}

const VGC_BOT_WARN_SECONDS = 2 * 3600;
const VGC_BOT_STALE_SECONDS = 6 * 3600;
const PKMN_TEAMS_WARN_SECONDS = Math.round(4.5 * 86400);
const PKMN_TEAMS_STALE_SECONDS = 7 * 86400;

function buildPoolsTooltip(
  p: system.PoolSyncStatus | undefined
): util.LocalizedTitleAttrs | Record<string, never> {
  if (!p) return {};
  const parts: util.LocalizedTitlePart[] = [];
  if (p.vgcBot) {
    const meta = [`${p.vgcBot.teams.toLocaleString('en-US')} teams`];
    if (p.vgcBot.liveTeams) meta.push(`${p.vgcBot.liveTeams} live`);
    if (p.vgcBot.lastBattleId !== undefined) meta.push(`#${p.vgcBot.lastBattleId}`);
    parts.push({prefix: `vgc.bot (${meta.join(', ')}): `, epoch: p.vgcBot.updatedAt});
  }
  if (p.pkmnTeams) {
    const sha = p.pkmnTeams.commit ? ` (${p.pkmnTeams.commit})` : '';
    parts.push({prefix: `pkmn/teams${sha}: `, epoch: p.pkmnTeams.updatedAt});
  }
  return util.localizedTitle(parts);
}

function renderPoolPart(
  label: string,
  epoch: number | undefined,
  now: number,
  warnSeconds: number,
  staleSeconds: number
): util.Child {
  if (epoch === undefined) return <span className='muted'>{label} none</span>;
  const age = Math.max(0, now - epoch);
  const cls = age >= staleSeconds ? 'no' : age >= warnSeconds ? 'warn' : 'yes';
  return <span className={cls}>{label} {formatAge(age)} ago</span>;
}

function renderPoolsRow(p: system.PoolSyncStatus | undefined, now: number): util.Child {
  return (
    <>
      {renderPoolPart(
        'vgc.bot',
        p?.vgcBot?.updatedAt,
        now,
        VGC_BOT_WARN_SECONDS,
        VGC_BOT_STALE_SECONDS
      )}
      {' · '}
      {renderPoolPart(
        'teams',
        p?.pkmnTeams?.updatedAt,
        now,
        PKMN_TEAMS_WARN_SECONDS,
        PKMN_TEAMS_STALE_SECONDS
      )}
    </>
  );
}

function renderArenaAuditRow(
  audit: system.TelemetryAuditStatus | undefined,
  now: number
): util.Child {
  if (!audit) return <span className='muted'>none</span>;
  const age = Math.max(0, now - audit.completedAt);
  if (audit.error) {
    return (
      <>
        <span className='no'>error</span>
        {' · '}
        <span id='admin-audit-age' className='muted'>{formatAge(age)} ago</span>
      </>
    );
  }
  const hasHigh = audit.flags.some(f => f.severity === 'high');
  const cls = hasHigh ? 'no' : audit.flags.length > 0 ? 'warn' : 'yes';
  return (
    <>
      <span className={cls}>
        {audit.gamesScanned.toLocaleString('en-US')}{' '}
        {audit.gamesScanned === 1 ? 'battle' : 'battles'}
      </span>
      {' · '}
      <span id='admin-audit-age' className='muted'>{formatAge(age)} ago</span>
    </>
  );
}

function buildBackupTooltip(
  b: system.BackupStatus
): util.LocalizedTitleAttrs | Record<string, never> {
  const parts: util.LocalizedTitlePart[] = [];
  if (b.lastBackupAt !== undefined) parts.push({prefix: 'Backup: ', epoch: b.lastBackupAt});
  if (b.lastArchiveUploadAt !== undefined) {
    parts.push({prefix: 'GCS sync: ', epoch: b.lastArchiveUploadAt});
  }
  if (b.archiveError && b.archiveErrorAt !== undefined) {
    parts.push({prefix: 'Failed: ', epoch: b.archiveErrorAt});
  }
  if (b.checkedAt !== undefined) parts.push({prefix: 'Checked: ', epoch: b.checkedAt});
  return util.localizedTitle(parts);
}

function renderBackupDbPart(b: system.BackupStatus, now: number): util.Child {
  if (b.lastBackupAt === undefined) {
    return <span className='no'>DB none</span>;
  }
  const age = now - b.lastBackupAt;
  const stale = age > BACKUP_STALE_SECONDS;
  const metaParts: string[] = [];
  if (b.lastBackupBytes !== undefined) metaParts.push(formatBytes(b.lastBackupBytes));
  if (b.backupCount !== undefined) metaParts.push(`${b.backupCount} kept`);
  return (
    <>
      <span className={stale ? 'warn' : 'yes'}>DB {formatAge(age)} ago</span>
      {metaParts.length > 0 && (
        <> <span className='muted'>({metaParts.join(' · ')})</span></>
      )}
    </>
  );
}

function renderBackupGcsPart(
  b: system.BackupStatus,
  now: number,
  pending = false
): util.Child {
  const stale =
    b.lastArchiveUploadAt === undefined ||
    now - b.lastArchiveUploadAt > ARCHIVE_STALE_SECONDS;
  return (
    <>
      {b.lastArchiveUploadAt !== undefined ? (
        <span className={stale ? 'warn' : 'yes'}>
          GCS {formatAge(now - b.lastArchiveUploadAt)} ago
        </span>
      ) : pending && !b.archiveError ? (
        <span className='muted'>GCS pending</span>
      ) : (
        <span className='warn'>GCS none</span>
      )}
      {b.archiveError && (
        <span
          className='sys-line no'
          {...(b.archiveErrorAt !== undefined
            ? util.localizedTitle([{prefix: 'Failed ', epoch: b.archiveErrorAt}])
            : {})}
        >
          {b.archiveError}
          {b.archiveErrorAt !== undefined && (
            <>
              {' '}
              <span className='muted'>({formatAge(now - b.archiveErrorAt)} ago)</span>
            </>
          )}
        </span>
      )}
    </>
  );
}

function renderHostMeta(info: {
  gitCommit?: string;
  nodeVersion: string;
  load: system.LoadMetrics;
  collectedAt: number;
}): util.Child {
  const sampleAttrs = util.localizedTitle([{prefix: 'Sampled ', epoch: info.collectedAt}]);
  return (
    <span className='sys-meta muted' {...sampleAttrs}>
      {info.gitCommit && (
        <>
          <a
            href={`${REPO_COMMIT_URL}${encodeURIComponent(info.gitCommit)}`}
            target='_blank'
            rel='noopener noreferrer'
            className='subtle'
            title={`Deployed commit ${info.gitCommit}`}
          >
            {info.gitCommit}
          </a>
          {' · '}
        </>
      )}
      {info.nodeVersion} · proc {formatUptime(info.load.processUptimeSeconds)}
    </span>
  );
}

function renderLoadRow(load: system.LoadMetrics): util.Child {
  const loadClass = load.load1 > load.cpus * 1.5
    ? 'no'
    : load.load1 > load.cpus ? 'warn' : undefined;
  return (
    <>
      <span className={loadClass}>
        {load.load1.toFixed(2)} / {load.load5.toFixed(2)} / {load.load15.toFixed(2)}
      </span>{' '}
      <span className='muted'>
        ({load.cpus} cores · up {formatUptime(load.uptimeSeconds)})
      </span>
    </>
  );
}

export interface SystemCardExtras {
  runningSmoke: number;
  queuedSmoke: number;
  stagedCount: number;
  unsentDms: number;
  smokeCadence: db.SmokeCadence;
}

function formatSmokeCadence(cadence: db.SmokeCadence): {
  text: string;
  className: string;
  title: string;
} {
  if (cadence.maxPerCycle <= 0) {
    return {
      text: 'Smoke paused',
      className: 'warn',
      title:
        'Smoke-test cadence: paused (0 per match cycle) — configure via pkmn set-smoke-cadence',
    };
  }
  if (cadence.everyCycles <= 1) {
    return {
      text: `Smoke ${cadence.maxPerCycle}/match`,
      className: 'muted',
      title:
        `Smoke-test cadence: up to ${cadence.maxPerCycle} per match cycle ` +
        '— configure via pkmn set-smoke-cadence',
    };
  }
  return {
    text: `Smoke ${cadence.maxPerCycle}/${cadence.everyCycles} matches`,
    className: 'muted',
    title:
      `Smoke-test cadence: up to ${cadence.maxPerCycle} every ${cadence.everyCycles} ` +
      'match cycles — configure via pkmn set-smoke-cadence',
  };
}

export function renderArenaQueueLine(
  extras: Omit<SystemCardExtras, 'unsentDms'>,
  outboxPending?: number
): util.Html {
  const cadence = formatSmokeCadence(extras.smokeCadence);
  return (
    <span id='admin-queue-line' className='sys-line'>
      <a
        href='#smoke-queue'
        className='subtle'
        title='View running and queued smoke tests below'
      >
        {extras.runningSmoke > 0 ? (
          <>
            <span className='muted'>Queue </span>
            <span className='yes'>{extras.runningSmoke} running</span>
            {extras.queuedSmoke > 0 && (
              <>
                <span className='muted'>, </span>
                <span className='warn'>{extras.queuedSmoke} queued</span>
              </>
            )}
          </>
        ) : (
          <span className={extras.queuedSmoke > 0 ? 'warn' : 'muted'}>
            Queue {extras.queuedSmoke} queued
          </span>
        )}
      </a>
      {extras.stagedCount > 0 && (
        <>
          {' · '}
          <span
            className='warn'
            title='Diagnostic smoke runs awaiting owner activation or discard'
          >
            {extras.stagedCount} staged
          </span>
        </>
      )}
      {outboxPending !== undefined && (
        <>
          {' · '}
          <span
            className={outboxPending > 0 ? 'warn' : 'muted'}
            title='Completed match/smoke payloads buffered on Arena awaiting VPS flush'
          >
            Outbox {outboxPending}
          </span>
        </>
      )}
      {' · '}
      <span className={cadence.className} title={cadence.title}>
        {cadence.text}
      </span>
    </span>
  );
}

export function renderSystemCards(
  sys: AdminSystemSnapshot,
  now: number,
  extras: SystemCardExtras
): util.Html {
  const {vps, arena: arenaSys, lastHeartbeatAt} = sys;
  const vpsSampleAttrs = util.localizedTitle([{prefix: 'Sampled ', epoch: vps.collectedAt}]);
  const arenaSampleAttrs = arenaSys
    ? util.localizedTitle([{prefix: 'Sampled ', epoch: arenaSys.collectedAt}])
    : {};

  const vpsNetErrs = (vps.network.rxErrors ?? 0) + (vps.network.txErrors ?? 0);
  const tlsClass = vps.tlsCert
    ? (vps.tlsCert.daysRemaining < TLS_CRIT_DAYS
      ? 'no'
      : vps.tlsCert.daysRemaining < TLS_WARN_DAYS ? 'warn' : 'muted')
    : 'muted';
  const tlsTitleAttrs = vps.tlsCert
    ? util.localizedTitle([
      {prefix: 'Expires ', epoch: vps.tlsCert.expiresAt},
      ...(vps.tlsCert.checkedAt !== undefined
        ? [{prefix: 'Checked ', epoch: vps.tlsCert.checkedAt}]
        : []),
    ])
    : {};

  const totalSse = vps.traffic.sse.battles + vps.traffic.sse.tournaments + vps.traffic.sse.admin;
  const p95Class = vps.traffic.p95LatencyMillis !== undefined
    ? (vps.traffic.p95LatencyMillis > P95_CRIT_MILLIS
      ? 'no'
      : vps.traffic.p95LatencyMillis > P95_WARN_MILLIS ? 'warn' : undefined)
    : undefined;

  const err5xxClass = vps.traffic.errors5xx1h > 0 ? 'no' : 'muted';
  const rateLimitWarn = vps.traffic.rateLimited4291h >= RATE_LIMIT_WARN_COUNT;
  const dmWarn = extras.unsentDms > 0;
  const last5xxTitleAttrs = vps.traffic.last5xx
    ? util.localizedTitle([
      `Last: ${vps.traffic.last5xx.status} ${vps.traffic.last5xx.path}`,
      {prefix: 'at ', epoch: vps.traffic.last5xx.at},
    ])
    : {};

  const hbStale = lastHeartbeatAt === undefined || now - lastHeartbeatAt > HEARTBEAT_STALE_SECONDS;
  const hbTitleAttrs = lastHeartbeatAt !== undefined
    ? util.localizedTitle([{prefix: 'Last heartbeat ', epoch: lastHeartbeatAt}])
    : {};
  const faultRatePct = vps.arenaFaults24h.matches > 0
    ? (vps.arenaFaults24h.faults / vps.arenaFaults24h.matches) * 100
    : 0;
  const faultClass = faultRatePct > FAULT_RATE_CRIT_PCT
    ? 'no'
    : faultRatePct > FAULT_RATE_WARN_PCT ? 'warn' : 'muted';
  const arenaNetErrs = arenaSys
    ? (arenaSys.network.rxErrors ?? 0) + (arenaSys.network.txErrors ?? 0)
    : 0;

  return (
    <>
      <div className='sys-card'>
        <div className='sys-head'>
          <span className='sys-title'>pkmn.ai</span>
          {renderHostMeta(vps)}
        </div>
        <dl className='sys-dl'>
          <dt>Load</dt>
          <dd {...vpsSampleAttrs}>{renderLoadRow(vps.load)}</dd>

          <dt>Memory</dt>
          <dd {...vpsSampleAttrs}>{renderMemoryRow(vps.memory)}</dd>

          <dt>Disk</dt>
          <dd {...vpsSampleAttrs}>
            {vps.disks.map(renderDiskRow)}
            <span className='sys-line muted'>
              SQLite {formatBytes(vps.database.dbBytes)}
              {vps.database.walBytes > 0 ? ` (+${formatBytes(vps.database.walBytes)} WAL)` : ''}
            </span>
          </dd>

          <dt>Network</dt>
          <dd>
            <span className='sys-line'>
              Internal: {renderProbeBadge(vps.network.internal, 'idle', INTERNAL_RTT_WARN_MILLIS)}
            </span>
            <span className='sys-line'>
              External: {renderProbeBadge(
                vps.network.external,
                'pending',
                EXTERNAL_RTT_WARN_MILLIS
              )}
              {vps.tlsCert && (
                <>
                  {' · '}
                  <span className={tlsClass} {...tlsTitleAttrs}>
                    TLS {vps.tlsCert.daysRemaining}d
                  </span>
                </>
              )}
            </span>
            {vps.network.iface && (
              <span className='sys-line muted'>
                {vps.network.iface}
                {vps.network.rxBytesPerSecond !== undefined &&
                  vps.network.txBytesPerSecond !== undefined &&
                  ` ↓${formatRate(vps.network.rxBytesPerSecond)} ` +
                  `↑${formatRate(vps.network.txBytesPerSecond)}`}
                {' · '}
                <span className={vpsNetErrs > 0 ? 'warn' : undefined}>{vpsNetErrs} err</span>
              </span>
            )}
          </dd>

          <dt>Traffic</dt>
          <dd>
            <span className='sys-line'>
              {vps.traffic.activeVisitors5m} active (5m) ·{' '}
              {totalSse} SSE{' '}
              <span className='muted'>
                ({vps.traffic.sse.battles} battles, {vps.traffic.sse.tournaments} tourney)
              </span>
            </span>
            <span className='sys-line muted'>
              {vps.traffic.requests1m} req/m ({vps.traffic.requests1h.toLocaleString('en-US')}/1h)
              {vps.traffic.meanLatencyMillis !== undefined && (
                <>
                  {' · '}{vps.traffic.meanLatencyMillis}ms avg
                  {vps.traffic.p95LatencyMillis !== undefined && (
                    <>
                      {' ('}
                      <span className={p95Class}>{vps.traffic.p95LatencyMillis}ms p95</span>
                      {')'}
                    </>
                  )}
                </>
              )}
            </span>
          </dd>

          <dt>Errors</dt>
          <dd>
            <span className={err5xxClass} {...last5xxTitleAttrs}>
              {vps.traffic.errors5xx1h} 5xx
            </span>
            {' · '}
            <span className='muted'>
              {vps.traffic.errors4xx1h} 4xx
              {vps.traffic.rateLimited4291h > 0 && (
                <>
                  {' ('}
                  <span className={rateLimitWarn ? 'warn' : undefined}>
                    {vps.traffic.rateLimited4291h} 429
                  </span>
                  {')'}
                </>
              )}
            </span>
            {' · '}
            <span
              className={dmWarn ? 'warn' : 'muted'}
              title={
                'Undelivered smoke/quarantine Discord DMs awaiting next 60s sync ' +
                'or owner Discord link'
              }
            >
              {extras.unsentDms} unsent DMs
            </span>
          </dd>

          <dt>Pools</dt>
          <dd {...buildPoolsTooltip(vps.pools)}>{renderPoolsRow(vps.pools, now)}</dd>

          <dt>Backups</dt>
          <dd {...buildBackupTooltip(vps.backups)}>
            {renderBackupDbPart(vps.backups, now)}
            {' · '}
            {renderBackupGcsPart(vps.backups, now, !arenaSys)}
          </dd>

          <dt>Updates</dt>
          <dd>{renderUpdatesRow(vps.updates)}</dd>
        </dl>
      </div>

      <div className='sys-card'>
        <div className='sys-head'>
          <span className='sys-title'>Arena</span>
          {arenaSys ? (
            renderHostMeta(arenaSys)
          ) : (
            <span className='sys-meta muted'>No heartbeat yet</span>
          )}
        </div>
        {!arenaSys ? (
          <>
            <p className='muted sys-waiting'>
              Waiting for Arena host telemetry on the next heartbeat.
            </p>
            <dl className='sys-dl'>
              <dt>Runtime</dt>
              <dd>{renderArenaQueueLine(extras)}</dd>
            </dl>
          </>
        ) : (
          <dl className='sys-dl'>
            <dt>Load</dt>
            <dd {...arenaSampleAttrs}>{renderLoadRow(arenaSys.load)}</dd>

            <dt>Memory</dt>
            <dd {...arenaSampleAttrs}>{renderMemoryRow(arenaSys.memory)}</dd>

            <dt>Disk</dt>
            <dd {...arenaSampleAttrs}>
              {arenaSys.disks.map(renderDiskRow)}
              {arenaSys.database && (
                <span className='sys-line muted'>
                  SQLite {formatBytes(arenaSys.database.dbBytes)}
                  {arenaSys.database.walBytes > 0
                    ? ` (+${formatBytes(arenaSys.database.walBytes)} WAL)`
                    : ''}
                </span>
              )}
            </dd>

            <dt>Network</dt>
            <dd>
              <span className='sys-line'>
                Internal:{' '}
                {renderProbeBadge(arenaSys.network.internal, 'idle', INTERNAL_RTT_WARN_MILLIS)}
                {' · '}
                External:{' '}
                {renderProbeBadge(arenaSys.network.external, 'pending', EXTERNAL_RTT_WARN_MILLIS)}
              </span>
              {arenaSys.network.iface && (
                <span className='sys-line muted'>
                  {arenaSys.network.iface}
                  {arenaSys.network.rxBytesPerSecond !== undefined &&
                    arenaSys.network.txBytesPerSecond !== undefined &&
                    ` ↓${formatRate(arenaSys.network.rxBytesPerSecond)} ` +
                    `↑${formatRate(arenaSys.network.txBytesPerSecond)}`}
                  {' · '}
                  <span className={arenaNetErrs > 0 ? 'warn' : undefined}>{arenaNetErrs} err</span>
                </span>
              )}
            </dd>

            <dt>Runtime</dt>
            <dd>
              <span className='sys-line'>
                Heartbeat{' '}
                {lastHeartbeatAt !== undefined ? (
                  <span
                    id='admin-hb-age'
                    className={hbStale ? 'no' : 'yes'}
                    {...hbTitleAttrs}
                  >
                    {formatAge(now - lastHeartbeatAt)} ago
                  </span>
                ) : (
                  <span className='no'>none</span>
                )}
                {arenaSys.podmanState && (
                  <>
                    {' · '}
                    <span
                      className={arenaSys.podmanState === 'running' ? 'yes' : 'warn'}
                      {...(arenaSys.podmanCheckedAt !== undefined
                        ? util.localizedTitle([
                          {prefix: 'Checked ', epoch: arenaSys.podmanCheckedAt},
                        ])
                        : {})}
                    >
                      Podman {arenaSys.podmanState}
                    </span>
                  </>
                )}
              </span>
              {renderArenaQueueLine(extras, arenaSys.outboxPending)}
            </dd>

            <dt>Errors</dt>
            <dd>
              <span className={arenaSys.daemonErrors > 0 ? 'no' : 'muted'}>
                {arenaSys.daemonErrors} daemon err
              </span>
              {' · '}
              <span className={faultClass}>
                24h faults {vps.arenaFaults24h.faults}/{vps.arenaFaults24h.matches} (
                {faultRatePct.toFixed(1)}%)
              </span>
            </dd>

            <dt>Audit</dt>
            <dd
              {...(arenaSys.audit
                ? util.localizedTitle([{prefix: 'Checked ', epoch: arenaSys.audit.completedAt}])
                : {})}
            >
              {renderArenaAuditRow(arenaSys.audit, now)}
            </dd>

            <dt>Backups</dt>
            <dd {...buildBackupTooltip(arenaSys.backups)}>
              {renderBackupDbPart(arenaSys.backups, now)}
              {' · '}
              {renderBackupGcsPart(arenaSys.backups, now)}
            </dd>

            <dt>Updates</dt>
            <dd>{renderUpdatesRow(arenaSys.updates)}</dd>
          </dl>
        )}
      </div>

      {arenaSys?.audit && (arenaSys.audit.flags.length > 0 || arenaSys.audit.error) && (
        <div className='sys-card sys-wide'>
          <div className='sys-head'>
            <span className='sys-title'>Audit</span>
          </div>
          {arenaSys.audit.error && (
            <p className='no audit-error'>{arenaSys.audit.error}</p>
          )}
          {arenaSys.audit.flags.length > 0 && (
            <div className='table-wrap'>
              <table className='sub-table'>
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Ladder</th>
                    <th>Severity</th>
                    <th>Signal</th>
                    <th className='num'>Battles</th>
                  </tr>
                </thead>
                <tbody>
                  {arenaSys.audit.flags.map(flag => (
                    <tr>
                      <td>
                        <a
                          href={`/projects/${encodeURIComponent(flag.slug)}/` +
                            `?v=${encodeURIComponent(flag.version)}` +
                            `#${encodeURIComponent(flag.ladderId.toLowerCase())}`}
                          className='subtle'
                        >
                          {flag.name ?? flag.slug}
                        </a>{' '}
                        <code className='muted'>{flag.version}</code>
                      </td>
                      <td><code>{flag.ladderId}</code></td>
                      <td>
                        <span className={flag.severity === 'high' ? 'no' : 'warn'}>
                          {flag.severity}
                        </span>
                      </td>
                      <td className='wrap' title={flag.detail}>{flag.summary}</td>
                      <td className='num'>{flag.games}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function renderSystemSection(
  sys: AdminSystemSnapshot,
  now: number,
  extras: SystemCardExtras
): util.Child {
  const auditCompletedAt = sys.arena?.audit?.completedAt;
  return (
    <section id='system'>
      <div className='section-head'>
        <h2><a href='#system' className='subtle'>System</a></h2>
      </div>
      <div
        id='system-cards'
        className='sys-grid'
        data-generated-at={String(now)}
        data-heartbeat-at={sys.lastHeartbeatAt !== undefined ? String(sys.lastHeartbeatAt) : ''}
        data-audit-at={auditCompletedAt !== undefined ? String(auditCompletedAt) : ''}
      >
        {renderSystemCards(sys, now, extras)}
      </div>
    </section>
  );
}

export function renderAdminLivePanel(
  live: AdminLiveBattle,
  updatedAt: number,
  now: number
): util.Html {
  const links = {
    publicDir: '',
    projectMeta: new Map(),
    profileSlugs: new Set([live.p1.slug, live.p2.slug]),
  };
  const liveDoc: arena.LiveDocument = {
    updatedAt,
    stale: false,
    live,
    recentMatches: [],
  };
  return (
    <div className='live-panel'>
      {ui.renderLivePanelInner(liveDoc, now, links, {}, {
        matchIdHref: '/arena/battles/',
        hidePickReason: true,
      })}
    </div>
  );
}

