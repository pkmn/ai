import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as querystring from 'querystring';

import polka from 'polka';

import {
  RETIRE_OVERRIDE_LOS_WARNING,
  isEntryRanked,
  loadLadderPools,
  vgcBotFormatForPoolDir,
} from '../db';
import type * as db from '../db';
import {header, injectLiveBanner, renderErrorPage, renderer} from '../static/build';
import {renderLiveDiagnosticMeta} from '../static/ui/diagnostic';
import * as util from '../static/util';

import * as arena from './arena';
import {Auth, REGISTER_ISSUE_URL, isAdmin, isCrossSiteRequest} from './auth';
import * as badges from './badges';
import {bundleClient} from './bundle';
import {extractPerspectiveLogs} from './protocol';
import * as ratings from './ratings';
import * as render from './render';
import * as serverTeams from './teams';

export const isGitHubReleaseAssetApiUrl = arena.isGitHubReleaseAssetApiUrl;
export const isAllowedBundleHost = arena.isAllowedBundleHost;
export const isAllowedOciRegistryHost = arena.isAllowedOciRegistryHost;
export const encryptSecret = arena.encryptSecret;
export const decryptSecret = arena.decryptSecret;

export function deducePackageFormat(url: string): db.PackageFormat {
  const cleanPath = url.split(/[?#]/)[0].toLowerCase();
  if (
    cleanPath.endsWith('.tar.gz') ||
    cleanPath.endsWith('.tgz') ||
    cleanPath.endsWith('.tar.xz') ||
    cleanPath.endsWith('.txz') ||
    cleanPath.endsWith('.tar.zst') ||
    cleanPath.endsWith('.tzst') ||
    arena.isGitHubReleaseAssetApiUrl(url)
  ) {
    return 'bundle';
  }
  return 'oci';
}

const SHA256_INPUT_RE = /^(?:sha256:)?([0-9a-fA-F]{64})(?:\s+\*?\S.*)?$/;
const OCI_DIGEST_SUFFIX_RE = /@sha256:([0-9a-fA-F]{64})$/;
const OCI_REF_RE = new RegExp(
  '^[A-Za-z0-9._-]+(?::\\d{1,5})?/[A-Za-z0-9._/-]+' +
  '(?::[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-fA-F]{64})?$'
);
const MAX_SUBMISSION_BYTES = 512 * 1024;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_ATTEMPTS = 5;

export const API_TOKEN_PREFIX = 'pkmn_';

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateApiToken(
  bytes: Buffer = crypto.randomBytes(32)
): {token: string; hash: string; prefix: string} {
  const token = `${API_TOKEN_PREFIX}${bytes.toString('base64url')}`;
  return {
    token,
    hash: hashApiToken(token),
    prefix: token.slice(0, 12),
  };
}

export function extractDeveloperApiToken(req: http.IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!m?.[1].startsWith(API_TOKEN_PREFIX)) return undefined;
  return m[1];
}

export function normalizeSha256(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const m = SHA256_INPUT_RE.exec(trimmed);
  return m ? m[1].toLowerCase() : undefined;
}

export function extractOciSha256(url: string): string | undefined {
  const m = OCI_DIGEST_SUFFIX_RE.exec(url.trim());
  return m ? m[1].toLowerCase() : undefined;
}

// Strips query parameters (which may contain presigned S3/R2/B2/GCS signatures) before echoing
// a previous artifact URL back into HTML prefill or History reuse attributes.
export function sanitizePrefillUrl(url: string): string {
  const trimmed = url.trim();
  const qIdx = trimmed.indexOf('?');
  if (qIdx < 0) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      parsed.pathname.includes('/contents/')
    ) {
      const ref = parsed.searchParams.get('ref');
      return ref
        ? `${parsed.origin}${parsed.pathname}?ref=${encodeURIComponent(ref)}`
        : `${parsed.origin}${parsed.pathname}`;
    }
  } catch {}
  return trimmed.slice(0, qIdx);
}

const ACCOUNT_CSS = fs.readFileSync(util.root('static', 'style', 'account.css'), 'utf8');
const STYLE = `${render.AI_PANEL_STYLE}\n${ACCOUNT_CSS}`;

export interface Options {
  db: db.Database;
  auth: Auth;
  arena?: arena.Handle;
  poolsByLadder?: Map<string, string[]>;
  refreshVgcBotPool?: (format: string) => Promise<void>;
  rateLimitMaxAttempts?: number;
  now?: () => number;
  randomTokenBytes?: () => Buffer;
  onSubmissionChanged?: () => void;
}

function sendHtml(res: http.ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
  res.end(html);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: object,
  extraHeaders?: http.OutgoingHttpHeaders
) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function redirect(res: http.ServerResponse, location: string, status = 302) {
  res.writeHead(status, {
    Location: location,
    'Cache-Control': 'private, no-store',
  });
  res.end();
}

export interface RankingEta {
  matchesNeeded: number;
  estimatedAt?: number;
  rate?: number;
}

function renderActiveSection(
  entries: db.ActiveEntryView[],
  agentSlug: string,
  rankingEtas?: ReadonlyMap<string, RankingEta>,
  canManageEntries = true
): util.Html {
  if (!entries.length) {
    return (
      <section id='active'>
        <h2><a href='#active' className='subtle'>Active</a></h2>
        <p className='muted'>No active versions on any ladder yet.</p>
      </section>
    );
  }

  const nonAnchorActiveByLadder = new Map<string, number>();
  for (const e of entries) {
    if (!e.isAnchor && e.ladderStatus === 'active') {
      nonAnchorActiveByLadder.set(e.ladderId, (nonAnchorActiveByLadder.get(e.ladderId) ?? 0) + 1);
    }
  }

  return (
    <section id='active'>
      <h2><a href='#active' className='subtle'>Active</a></h2>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Ladder</th>
              <th>Version</th>
              <th className='num'>Rank</th>
              <th className='num'>Elo</th>
              <th className='num' title={render.WTL_HEADER_TITLE}>W–T–L</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(e => {
              const isChampion = e.role === 'champion';
              const w = e.ww + e.wt;
              const l = e.ll + e.tl;
              const t = e.split;
              const wtlTip = render.formatMatchRecordTooltip(e);
              const elo = Math.round(e.elo);
              const ci = Math.round(1.96 * e.se);
              const ranked = isEntryRanked(e);
              const eta = !ranked
                ? rankingEtas?.get(`${e.ladderId}:${e.versionId}`)
                : undefined;
              const etaPlural = eta?.matchesNeeded === 1 ? '' : 'es';
              const etaRatePart = eta?.rate ? ` (~${eta.rate.toFixed(1)}/d)` : '';
              const etaSummary = eta
                ? `~${eta.matchesNeeded} more match${etaPlural} to become ranked${etaRatePart}`
                : '';
              const etaTitle = eta
                ? `${etaSummary} — view precision estimate on profile`
                : undefined;
              const ladderKey = arena.ladderKey({
                id: e.ladderId,
                slot: e.slot,
                status: e.ladderStatus,
              });
              const projHref =
                `/projects/${encodeURIComponent(agentSlug)}/` +
                `#${encodeURIComponent(ladderKey.toLowerCase())}`;
              const canRetire =
                canManageEntries &&
                !e.isAnchor &&
                e.ladderStatus === 'active' &&
                ranked &&
                (nonAnchorActiveByLadder.get(e.ladderId) ?? 0) >= 2;
              const statusNode: util.Child = ranked ? (
                <>
                  <span className='yes'>Ranked</span>
                  {canRetire && (
                    <>
                      {' '}
                      <span className='muted'>
                        (
                        <button
                          type='button'
                          className='link-btn retire-entry-btn'
                          data-ladder-id={e.ladderId}
                          data-ladder-name={e.ladderName}
                          data-version-id={String(e.versionId)}
                          data-version={e.version}
                          data-elo={String(elo)}
                          data-ci={String(ci)}
                          data-matches={String(e.matches)}
                        >
                          retire
                        </button>
                        )
                      </span>
                    </>
                  )}
                </>
              ) : (
                <>
                  <span className='muted'>Provisional</span>
                  {eta && eta.matchesNeeded > 0 && (
                    <>
                      {' '}
                      <a href={projHref} className='subtle muted' title={etaTitle}>
                        (
                        {eta.estimatedAt !== undefined ? (
                          <>est. <util.Time epoch={eta.estimatedAt} format='date' /></>
                        ) : (
                          `+${eta.matchesNeeded}m`
                        )}
                        )
                      </a>
                    </>
                  )}
                </>
              );

              const href = arena.ladderHref({
                id: e.ladderId,
                slot: e.slot,
                status: e.ladderStatus,
              });
              const fullLadderName = arena.formatLadderFullName({
                slot: e.slot,
                name: e.ladderName,
              });
              const ladderCell = (
                <td>
                  <a href={href} className='subtle'>
                    <tt>{fullLadderName}</tt>
                  </a>
                </td>
              );

              if (isChampion) {
                return (
                  <tr>
                    {ladderCell}
                    <td>
                      <code><strong>{e.version}</strong></code>
                      {util.renderInfoDot(e.smokeInfoStatus)}
                    </td>
                    <td className='num'>
                      {ranked && e.rankCurrent !== undefined
                        ? <strong>#{e.rankCurrent}</strong>
                        : <span className='muted'>—</span>}
                    </td>
                    <td className='num'>
                      <strong>{elo}</strong> <span className='muted'>±{ci}</span>
                    </td>
                    <td className='num' title={wtlTip}>{w}–{t}–{l}</td>
                    <td>{statusNode}</td>
                  </tr>
                );
              }

              return (
                <tr className='secondary'>
                  {ladderCell}
                  <td>
                    <code>{e.version}</code>
                    {util.renderInfoDot(e.smokeInfoStatus)}
                  </td>
                  <td className='num muted'>—</td>
                  <td className='num'>{elo} <span className='muted'>±{ci}</span></td>
                  <td className='num' title={wtlTip}>{w}–{t}–{l}</td>
                  <td>{statusNode}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function renderLiveDiagnosticSection(
  liveDiagnostic: arena.LiveDiagnostic | undefined,
  hasPending: boolean,
  now: number
): util.Child {
  if (!liveDiagnostic && !hasPending) return undefined;
  const aiHtml = liveDiagnostic
    ? render.renderAiPanelHtml(
      liveDiagnostic.p1.name,
      liveDiagnostic.p2.name,
      liveDiagnostic.p1.info,
      liveDiagnostic.p2.info,
      liveDiagnostic.winHistory,
      {interactive: false}
    )
    : '';
  const initialMeta = liveDiagnostic
    ? JSON.stringify({
      format: liveDiagnostic.format,
      phase: liveDiagnostic.phase,
      turn: liveDiagnostic.turn,
      activeSlot: liveDiagnostic.activeSlot,
      turnStartedAt: liveDiagnostic.turnStartedAt,
      turnBudgetSeconds: liveDiagnostic.turnBudgetSeconds,
      incrementSeconds: liveDiagnostic.incrementSeconds,
      startedAt: liveDiagnostic.startedAt,
      p1: {
        bankSeconds: liveDiagnostic.p1.bankSeconds,
        thinking: liveDiagnostic.p1.thinking,
        peakRam: liveDiagnostic.p1.peakRam,
      },
      p2: {
        bankSeconds: liveDiagnostic.p2.bankSeconds,
        thinking: liveDiagnostic.p2.thinking,
        peakRam: liveDiagnostic.p2.peakRam,
      },
    })
    : undefined;
  return (
    <section
      id='live-diagnostic'
      className={liveDiagnostic ? 'live-diag-box' : 'live-diag-box hide'}
      data-server-now={String(now)}
      data-initial-meta={initialMeta}
      data-initial-key={liveDiagnostic
        ? `${liveDiagnostic.versionId}:${liveDiagnostic.format}`
        : undefined}
      data-initial-lines={liveDiagnostic?.lines?.length
        ? JSON.stringify(liveDiagnostic.lines)
        : undefined}
      data-initial-p1-lines={liveDiagnostic?.p1Lines?.length
        ? JSON.stringify(liveDiagnostic.p1Lines)
        : undefined}
      data-initial-p2-lines={liveDiagnostic?.p2Lines?.length
        ? JSON.stringify(liveDiagnostic.p2Lines)
        : undefined}
    >
      <div className='live-diag-head'>
        <strong id='diag-live-title'>
          {liveDiagnostic
            ? `${liveDiagnostic.version} — ${liveDiagnostic.targetName}`
            : 'Live Diagnostic'}
        </strong>
        <span id='diag-live-meta' className='muted'>
          {liveDiagnostic
            ? renderLiveDiagnosticMeta(liveDiagnostic, now)
            : 'Waiting for diagnostic run…'}
        </span>
      </div>
      <div id='diag-live-ai' className={aiHtml ? 'ai-panel' : 'ai-panel hide'}>
        {aiHtml ? util.raw(aiHtml) : undefined}
      </div>
      <div className='viewer-wrap'>
        <iframe
          id='diag-live-frame'
          className='viewer-frame'
          src={liveDiagnostic ? '/arena/viewer/' : undefined}
          title='Live diagnostic battle viewer'
          sandbox='allow-scripts'
        />
      </div>
    </section>
  );
}

export function formatSmokeStatsText(v: db.VersionHistoryView): string | undefined {
  const statsParts: string[] = [];
  if (v.smokeDurationMillis !== undefined) {
    statsParts.push(`${(v.smokeDurationMillis / 1000).toFixed(1)}s`);
  }
  if (v.smokeInitMillis !== undefined) {
    statsParts.push(`${v.smokeInitMillis}ms init`);
  }
  if (v.smokeTeamPreviewMillis !== undefined) {
    statsParts.push(`${v.smokeTeamPreviewMillis}ms team`);
  }
  if (v.smokeTurnMillis !== undefined) {
    statsParts.push(`${v.smokeTurnMillis}ms/turn`);
  }
  if (v.smokePeakRam !== undefined) {
    statsParts.push(`${v.smokePeakRam.toLocaleString('en-US')} MiB`);
  }
  return statsParts.length > 0 ? statsParts.join(' · ') : undefined;
}

export function diagnosticTargetLabel(
  d: db.SmokeDiagnosticSummary,
  ladderNameById: ReadonlyMap<string, string>
): string {
  if (d.ladderId) return ladderNameById.get(d.ladderId) ?? d.ladderId;
  if (d.tournamentId) return `T#${d.tournamentId}`;
  return d.format;
}

export function renderDiagnosticLinks(
  diagnostics: db.SmokeDiagnosticSummary[] | undefined,
  ladderNameById: ReadonlyMap<string, string>,
  apiPrefix = '/api/account/diagnostics'
): util.Child {
  const available = diagnostics?.filter(d => d.hasStderr || d.hasLog);
  if (!available?.length) return undefined;
  const multi = available.length > 1;
  return (
    <div className='diag-links'>
      {available.map(d => (
        <span>
          {multi && <><tt>{diagnosticTargetLabel(d, ladderNameById)}</tt>: </>}
          {d.hasStderr && <a href={`${apiPrefix}/${d.id}/stderr`}>STDERR</a>}
          {d.hasStderr && d.hasLog && ' · '}
          {d.hasLog && <a href={`${apiPrefix}/${d.id}/log?download=1`}>log</a>}
        </span>
      ))}
    </div>
  );
}

const safeAttachmentToken = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-');

export function sendDiagnosticLogResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string; name: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.searchParams.get('download') === '1') {
    const filename = [
      safeAttachmentToken(agent.slug),
      safeAttachmentToken(diag.version),
      safeAttachmentToken(diag.format),
    ].join('-') + '.log';
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.end(diag.battleLog);
    return;
  }
  const lines = diag.battleLog ? diag.battleLog.split('\n') : [];
  const {p1Lines, p2Lines} = extractPerspectiveLogs(lines);
  sendJson(res, 200, {
    id: diag.id,
    versionId: diag.versionId,
    version: diag.version,
    format: diag.format,
    turns: diag.turns,
    endReason: diag.endReason,
    durationMillis: diag.durationMillis,
    p1Name: `${agent.name} (P1)`,
    p2Name: `${agent.name} (P2)`,
    lines,
    p1Lines,
    p2Lines,
    ...(diag.p1CpuCores !== undefined ? {p1CpuCores: diag.p1CpuCores} : {}),
    ...(diag.p2CpuCores !== undefined ? {p2CpuCores: diag.p2CpuCores} : {}),
    ...(diag.p1GpuPercent !== undefined ? {p1GpuPercent: diag.p1GpuPercent} : {}),
    ...(diag.p2GpuPercent !== undefined ? {p2GpuPercent: diag.p2GpuPercent} : {}),
    ...(diag.p1PeakRam !== undefined ? {p1PeakRam: diag.p1PeakRam} : {}),
    ...(diag.p2PeakRam !== undefined ? {p2PeakRam: diag.p2PeakRam} : {}),
  });
}

export function sendDiagnosticStderrResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const slot = url.searchParams.get('slot');
  let body: string;
  let slotSuffix = '';
  if (slot === 'p1') {
    body = diag.p1Stderr ?? '';
    slotSuffix = '-p1';
  } else if (slot === 'p2') {
    body = diag.p2Stderr ?? '';
    slotSuffix = '-p2';
  } else {
    const sections: string[] = [];
    if (diag.p1Stderr) sections.push(`=== P1 stderr ===\n${diag.p1Stderr}`);
    if (diag.p2Stderr) sections.push(`=== P2 stderr ===\n${diag.p2Stderr}`);
    body = sections.join('\n\n');
  }
  const filename = [
    safeAttachmentToken(agent.slug),
    safeAttachmentToken(diag.version),
    safeAttachmentToken(diag.format),
  ].join('-') + `${slotSuffix}-stderr.txt`;
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(body);
}

function renderStagedInfoNotice(status?: util.InfoStatus): util.Child {
  if (status === undefined || status === 'full') return undefined;
  if (status === 'partial') {
    return (
      <div className='staged-info'>
        {util.renderInfoDot(status)}
        <strong><code>/info</code> telemetry: partial</strong> — emits <code>/info</code> before
        every choice, but is missing <code>win</code> or <code>policy</code> on at least one
        choice. We strongly encourage adding <code>win</code> probability,{' '}
        <code>policy</code> (kept private), and any other search stats your agent can report (
        <code>depth</code>, <code>seldepth</code>, <code>nodes</code>, <code>nps</code>) before
        activating to improve spectating and aid anti-cheat (
        <a href='/arena/rules/#Protocol'>protocol</a>).
      </div>
    );
  }
  return (
    <div className='staged-info'>
      {util.renderInfoDot(status)}
      <strong><code>/info</code> telemetry: none</strong> — no consistent <code>/info</code>{' '}
      output was detected before every choice. We strongly encourage adding <code>/info</code>{' '}
      with <code>win</code> probability, <code>policy</code> (kept private), and any other search
      stats your agent can report (<code>depth</code>, <code>seldepth</code>,{' '}
      <code>nodes</code>, <code>nps</code>) before activating to improve spectating and aid
      anti-cheat (<a href='/arena/rules/#Protocol'>protocol</a>).
    </div>
  );
}

function renderStagedSection(opts: {
  versions: db.VersionHistoryView[];
  ladderNameById: Map<string, string>;
  openLadderIds: ReadonlySet<string>;
  qualifiedOpenLadderIds: ReadonlySet<string>;
  stagedLadderBlocks?: ReadonlyMap<string, string>;
  replacementOptionsByLadder?: ReadonlyMap<string, db.LadderReplacementOptions>;
  agentQualified: boolean;
  unlimitedSmokeTests: boolean;
  tournamentById: Map<string, db.TournamentSubmissionStatus>;
  now: number;
}): util.Child {
  const staged = opts.versions.filter(v => v.smokeStatus === 'staged');
  if (!staged.length) return undefined;

  return (
    <section id='staged-review'>
      <h2><a href='#staged-review' className='subtle'>Awaiting Activation</a></h2>
      {staged.map(v => {
        const targets = [
          ...v.ladders.map(id => opts.ladderNameById.get(id) ?? id),
          ...(v.tournamentNames ?? []),
        ];
        const statsText = formatSmokeStatsText(v);
        let activateDisabledAttrs: util.LocalizedTitleAttrs | Record<string, never> = {};
        if (v.ladders.length > 0) {
          const openTargets = v.ladders.filter(id => opts.qualifiedOpenLadderIds.has(id));
          if (!opts.agentQualified) {
            activateDisabledAttrs = {title: 'Project qualification is pending staff review.'};
          } else if (!openTargets.length) {
            activateDisabledAttrs = v.ladders.some(id => opts.openLadderIds.has(id))
              ? {title: 'Project is no longer qualified for the target ladders of this version.'}
              : {title: 'All target ladders for this version have closed.'};
          } else if (opts.stagedLadderBlocks) {
            const blockedReason = openTargets
              .map(id => opts.stagedLadderBlocks!.get(id))
              .find(Boolean);
            if (blockedReason) {
              activateDisabledAttrs = {title: blockedReason};
            }
          }
        } else if (v.tournaments.length > 0) {
          for (const tid of v.tournaments) {
            const ts = opts.tournamentById.get(tid);
            if (!ts || opts.now >= ts.closesAt) {
              activateDisabledAttrs = ts
                ? util.localizedTitle([{
                  prefix: `Entries for ${ts.name} closed at `,
                  epoch: ts.closesAt,
                  suffix: '.',
                  format: 'datetime',
                }])
                : {title: 'Target tournament is no longer open for entries.'};
              break;
            }
            if (ts.maxEntrants !== undefined && ts.entrantCount >= ts.maxEntrants) {
              activateDisabledAttrs = {
                title: `Entries for ${ts.name} are full (${ts.entrantCount}/${ts.maxEntrants}).`,
              };
              break;
            }
          }
        }
        const shortSha = v.sha256
          ? `sha256:${v.sha256.slice(0, 4)}…${v.sha256.slice(-4)}`
          : undefined;
        const replacementTargets = v.ladders
          .filter(id => opts.qualifiedOpenLadderIds.has(id))
          .map(id => opts.replacementOptionsByLadder?.get(id))
          .filter((r): r is db.LadderReplacementOptions => r !== undefined);
        return (
          <div className='staged-box' data-version-id={v.id}>
            <div className='staged-head'>
              <span>
                <strong><code>{v.version}</code></strong>
                {util.renderInfoDot(v.smokeInfoStatus)} passed diagnostic testing on{' '}
                <tt>{targets.join(', ')}</tt>
                {(shortSha || statsText) && (
                  <>
                    {' '}
                    <span className='muted'>
                      (
                      {shortSha && <tt title={v.sha256}>{shortSha}</tt>}
                      {shortSha && statsText && ' · '}
                      {statsText}
                      )
                    </span>
                  </>
                )}
              </span>
              <div className='staged-actions'>
                <button
                  type='button'
                  className='btn staged-action-btn'
                  data-version-id={v.id}
                  data-action='activate'
                  disabled={Boolean(activateDisabledAttrs.title)}
                  {...activateDisabledAttrs}
                >
                  Activate
                </button>
                <button
                  type='button'
                  className='btn btn-secondary staged-action-btn'
                  data-version-id={v.id}
                  data-action='discard'
                  data-unlimited={opts.unlimitedSmokeTests ? 'true' : undefined}
                >
                  Discard
                </button>
              </div>
            </div>
            <div className='staged-meta muted'>
              Review the diagnostic replay in History below before going live.{' '}
              {v.ladders.length > 0
                ? `Activating starts the 14-day cooldown for ${
                  v.ladders.length === 1 ? 'this ladder' : 'the targeted ladders'
                }; `
                : 'Activating enters the tournament; '}
              {opts.unlimitedSmokeTests
                ? 'discarding frees the version label.'
                : 'discarding frees the version label and counts toward the 3-per-24h retry limit.'}
            </div>
            {replacementTargets.length > 0 && (
              <div className='staged-retire-list'>
                {replacementTargets.map(opt => {
                  const hiElo = Math.round(opt.higher.elo);
                  const hiCi = Math.round(opt.higher.ci95);
                  const loElo = Math.round(opt.lower.elo);
                  const loCi = Math.round(opt.lower.ci95);
                  const losPct = Math.round(opt.los * 100);
                  return (
                    <div className='staged-retire-row'>
                      <label className='staged-retire-label'>
                        <span>Replace on <tt>{opt.ladderName}</tt>:</span>
                        <select
                          className='min-select staged-retire-select'
                          data-ladder-id={opt.ladderId}
                          data-ladder-name={opt.ladderName}
                          data-higher-id={String(opt.higher.versionId)}
                          data-higher-version={opt.higher.version}
                          data-lower-version={opt.lower.version}
                          data-los={opt.los.toFixed(4)}
                          data-warn-threshold={String(RETIRE_OVERRIDE_LOS_WARNING)}
                        >
                          <option value={String(opt.lower.versionId)} selected={true}>
                            {opt.lower.version} ({loElo} ±{loCi}, {opt.lower.matches}m)
                          </option>
                          <option value={String(opt.higher.versionId)}>
                            {opt.higher.version} ({hiElo} ±{hiCi}, {opt.higher.matches}m)
                          </option>
                        </select>
                      </label>
                      <span className='muted staged-retire-los'>
                        LOS: <code>{opt.higher.version}</code> &gt;{' '}
                        <code>{opt.lower.version}</code> ({losPct}%)
                      </span>
                      <div className='staged-retire-warn no hide' />
                    </div>
                  );
                })}
              </div>
            )}
            {renderStagedInfoNotice(v.smokeInfoStatus)}
            {renderDiagnosticLinks(v.diagnostics, opts.ladderNameById)}
            <div className='staged-feedback hide' />
          </div>
        );
      })}
    </section>
  );
}

function renderHistorySection(
  versions: db.VersionHistoryView[],
  ladderById: Map<string, db.LadderRow>,
  ladderNameById: Map<string, string>,
  opts: {
    canReuse?: boolean;
    claimedVersions?: ReadonlySet<string>;
    canManageEntries?: boolean;
    qualifiedOpenLadderIds?: ReadonlySet<string>;
    inFlightLadderIds?: ReadonlySet<string>;
    reactivateBlocksByLadder?: ReadonlyMap<string, string>;
    replacementOptionsByLadder?: ReadonlyMap<string, db.LadderReplacementOptions>;
  } = {}
): util.Html {
  if (!versions.length) {
    return (
      <section id='history'>
        <h2><a href='#history' className='subtle'>History</a></h2>
        <p className='muted'>No versions submitted yet.</p>
      </section>
    );
  }

  const canReuse = Boolean(opts.canReuse);
  const claimedVersions = opts.claimedVersions ?? new Set<string>();
  const canManageEntries = Boolean(opts.canManageEntries);
  const qualifiedOpenLadderIds = opts.qualifiedOpenLadderIds ?? new Set<string>();
  const inFlightLadderIds = opts.inFlightLadderIds ?? new Set<string>();
  const reactivateBlocksByLadder = opts.reactivateBlocksByLadder;
  const replacementOptionsByLadder = opts.replacementOptionsByLadder;

  return (
    <section id='history'>
      <h2><a href='#history' className='subtle'>History</a></h2>
      <util.PaginatedTable
        head={(
          <tr>
            <th>Version</th>
            <th>Ladders</th>
            <th>Artifact</th>
            <th>Diagnostic</th>
            <th>State</th>
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          id: 'history-pager',
          label: 'Version history pagination',
          total: versions.length,
          singular: 'version',
          plural: 'versions',
        }}
      >
        {versions.map((v, idx) => {
          const ladderLabels: util.Child[] = v.ladders.map(id => {
            const ladder = ladderById.get(id);
            if (!ladder) return id;
            return (
              <a href={arena.ladderHref(ladder)} className='subtle'>
                {ladder.name}
              </a>
            );
          });
          const tourneyLabels: util.Child[] = v.tournamentEntries.map(({id: tid, name}) => {
            const m = /^Tournament #(\d+)/.exec(name);
            const label = m ? `T#${m[1]}` : name;
            return (
              <a
                href={`/arena/tournaments/${encodeURIComponent(tid)}/`}
                className='subtle'
                title={name}
              >
                {label}
              </a>
            );
          });
          const allLabels = [...ladderLabels, ...tourneyLabels];
          const laddersContent = allLabels.map((item, i) => (i === 0 ? item : [', ', item]));

          const shortSha = v.sha256
            ? `sha256:${v.sha256.slice(0, 4)}…${v.sha256.slice(-4)}`
            : undefined;
          const sizeMib = v.unpackedBytes !== undefined
            ? Math.max(1, Math.round(v.unpackedBytes / (1024 * 1024)))
            : undefined;
          const versionReusable =
            (v.smokeStatus === 'failed' || v.smokeStatus === 'discarded') &&
            !claimedVersions.has(v.version);

          const isTournamentOnly =
            ladderLabels.length === 0 && (v.tournamentNames?.length ?? 0) > 0;
          const isFullyActive = v.smokeStatus === 'passed' && (
            isTournamentOnly || (
              v.activeLadderNames.length > 0 &&
              v.activeLadderNames.length >= ladderLabels.length
            )
          );
          const isPartiallyActive = !isTournamentOnly &&
            v.smokeStatus === 'passed' &&
            v.activeLadderNames.length > 0 &&
            v.activeLadderNames.length < ladderLabels.length;
          const isRetired = !isTournamentOnly &&
            v.smokeStatus === 'passed' &&
            v.activeLadderNames.length === 0;

          let smokeCell: util.Child;
          if (v.smokeStatus === 'pending') {
            const queueText = v.queueAhead === undefined
              ? '—'
              : v.queueAhead === 0
                ? 'next in queue'
                : `${v.queueAhead} ahead`;
            smokeCell = <span className='muted'>{queueText}</span>;
          } else if (
            v.smokeStatus === 'passed' ||
            v.smokeStatus === 'staged' ||
            v.smokeStatus === 'discarded'
          ) {
            const statsText = formatSmokeStatsText(v);
            smokeCell = (
              <>
                {isRetired || v.smokeStatus === 'discarded'
                  ? <span>PASS</span>
                  : <span className='yes'>PASS</span>}
                {statsText && <> <span className='muted'>({statsText})</span></>}
                {renderDiagnosticLinks(v.diagnostics, ladderNameById)}
              </>
            );
          } else {
            const diagLinks = renderDiagnosticLinks(v.diagnostics, ladderNameById);
            const showInlineError = Boolean(v.smokeError) && (
              v.smokeStatus === 'quarantined' || !diagLinks
            );
            smokeCell = (
              <>
                {v.smokeStatus === 'quarantined'
                  ? (!showInlineError && !diagLinks
                    ? <span className='muted'>—</span>
                    : undefined)
                  : <span className='no'>FAIL</span>}
                {showInlineError && <div className='smoke-error muted'>{v.smokeError}</div>}
                {diagLinks}
              </>
            );
          }

          let stateCell: util.Child;
          if (v.smokeStatus === 'pending') {
            stateCell = <span className='muted'>Pending</span>;
          } else if (v.smokeStatus === 'staged') {
            stateCell = <a href='#staged-review'><strong>Staged</strong></a>;
          } else if (v.smokeStatus === 'discarded') {
            stateCell = <span className='muted'>Discarded</span>;
          } else if (v.smokeStatus === 'failed') {
            stateCell = <span className='muted'>Rejected</span>;
          } else if (v.smokeStatus === 'quarantined') {
            stateCell = <span className='no'>Quarantined</span>;
          } else if (isFullyActive) {
            stateCell = isTournamentOnly
              ? <span className='yes'>Entered</span>
              : <span className='yes'>Active</span>;
          } else if (isPartiallyActive) {
            stateCell = (
              <>Active <span className='muted'>({v.activeLadderNames.join(', ')})</span></>
            );
          } else {
            stateCell = <span className='muted'>Retired</span>;
          }

          const reactivatableLadders = canManageEntries && v.smokeStatus === 'passed'
            ? (v.retiredLadders ?? []).filter(r => qualifiedOpenLadderIds.has(r.ladderId))
            : [];
          const reactivateControls: util.Child = reactivatableLadders.length > 0 ? (
            <div className='history-entry-actions muted'>
              {reactivatableLadders.map((r, i) => {
                const inFlightReason = inFlightLadderIds.has(r.ladderId)
                  ? `A submission targeting ${r.ladderName} is already pending or staged.`
                  : undefined;
                const blockReason = inFlightReason ?? reactivateBlocksByLadder?.get(r.ladderId);
                const label = reactivatableLadders.length === 1 && v.ladders.length === 1
                  ? 'reactivate'
                  : `reactivate ${r.ladderName}`;
                const swapOpt = replacementOptionsByLadder?.get(r.ladderId);
                const swapJson = swapOpt ? JSON.stringify({
                  higher: {
                    versionId: swapOpt.higher.versionId,
                    version: swapOpt.higher.version,
                    elo: Math.round(swapOpt.higher.elo),
                    ci: Math.round(swapOpt.higher.ci95),
                    matches: swapOpt.higher.matches,
                  },
                  lower: {
                    versionId: swapOpt.lower.versionId,
                    version: swapOpt.lower.version,
                    elo: Math.round(swapOpt.lower.elo),
                    ci: Math.round(swapOpt.lower.ci95),
                    matches: swapOpt.lower.matches,
                  },
                  defaultRetireVersionId: swapOpt.defaultRetireVersionId,
                  los: Number(swapOpt.los.toFixed(4)),
                  warnThreshold: RETIRE_OVERRIDE_LOS_WARNING,
                }) : undefined;
                const btn = blockReason ? (
                  <button
                    type='button'
                    className='link-btn reactivate-entry-btn'
                    disabled={true}
                    {...util.localizedTitleFromText(blockReason)}
                  >
                    {label}
                  </button>
                ) : (
                  <button
                    type='button'
                    className='link-btn reactivate-entry-btn'
                    data-ladder-id={r.ladderId}
                    data-ladder-name={r.ladderName}
                    data-version-id={String(v.id)}
                    data-version={v.version}
                    data-elo={String(Math.round(r.elo))}
                    data-ci={String(Math.round(1.96 * r.se))}
                    data-matches={String(r.matches)}
                    data-swap={swapJson}
                  >
                    {label}
                  </button>
                );
                return (
                  <>
                    {i > 0 && ' · '}
                    <span className='reuse-wrap'>({btn})</span>
                  </>
                );
              })}
            </div>
          ) : undefined;

          const playableDiags = (v.diagnostics ?? []).filter(d => d.hasLog);
          const classes: string[] = [];
          if (playableDiags.length > 0) classes.push('battle-row');
          if (isRetired || v.smokeStatus === 'discarded') classes.push('secondary');
          if (idx >= util.TABLE_PAGE_SIZE) classes.push('hide');

          return (
            <tr
              className={classes.length > 0 ? classes.join(' ') : undefined}
              tabIndex={playableDiags.length > 0 ? 0 : undefined}
              aria-expanded={playableDiags.length > 0 ? 'false' : undefined}
              data-diag-ids={playableDiags.length > 0
                ? playableDiags.map(d => String(d.id)).join(',')
                : undefined}
              data-diag-labels={playableDiags.length > 0
                ? playableDiags.map(d => diagnosticTargetLabel(d, ladderNameById)).join('|')
                : undefined}
            >
              <td>
                {playableDiags.length > 0 && (
                  <span className='battle-toggle' aria-hidden='true'>▸</span>
                )}
                {isFullyActive
                  ? <code><strong>{v.version}</strong></code>
                  : <code>{v.version}</code>}
                {util.renderInfoDot(v.smokeInfoStatus)}
              </td>
              <td className='wrap'><tt>{laddersContent}</tt></td>
              <td className='wrap'>
                {shortSha
                  ? <tt title={v.sha256}>{shortSha}</tt>
                  : <span className='muted'>{v.smokeStatus === 'pending' ? 'pending' : '—'}</span>}
                {sizeMib !== undefined && (
                  <> <span className='muted'>({sizeMib} MiB)</span></>
                )}
                {canReuse && v.url && (
                  <>
                    {' '}
                    <span className='muted reuse-wrap'>
                      (
                      <button
                        type='button'
                        className='link-btn reuse-btn'
                        data-url={sanitizePrefillUrl(v.url)}
                        data-version={v.version}
                        data-reusable={versionReusable ? 'true' : 'false'}
                        data-ladders={v.ladders.join(',')}
                        data-tournaments={v.tournaments.join(',')}
                      >
                        reuse
                      </button>
                      )
                    </span>
                  </>
                )}
              </td>
              <td className='wrap'>{smokeCell}</td>
              <td>{stateCell}{reactivateControls}</td>
              <td className='num muted'>
                <util.Time
                  epoch={v.submittedAt}
                  format='date'
                  title={[{prefix: 'Submitted ', epoch: v.submittedAt}]}
                />
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    </section>
  );
}

function renderBadgeSection(
  agent: db.AgentRow,
  activeEntries: readonly db.ActiveEntryView[]
): util.Html {
  const slug = encodeURIComponent(agent.slug);
  const origin = 'https://pkmn.ai';
  const profileUrl = `${origin}/projects/${slug}/`;

  const slotLabels: Record<db.LadderSlot, string> = {
    rby: 'RBY',
    adv: 'ADV',
    sv: 'SV',
    rand: 'RAND',
    vgc: 'VGC',
  };
  const badgeLadders = badges.selectBestLadderStats(activeEntries);
  const activeSlots = [...new Set(badgeLadders.map(l => l.slot))];
  const ladderChoices: db.LadderSlot[] = activeSlots.length > 0
    ? activeSlots
    : ['rby', 'adv', 'sv', 'rand', 'vgc'];
  const defaultLadder = ladderChoices[0];

  const cardWidth = badges.computeCardBadgeWidth({
    name: agent.name,
    ladders: badgeLadders,
    logo: agent.logo ? {uri: '', width: 22, height: 22} : undefined,
  });
  const pillWidths: Record<string, number> = {};
  for (const slot of ladderChoices) {
    pillWidths[slot] = badges.computePillBadgeWidth(
      {name: agent.name, ladders: badgeLadders},
      slot
    );
  }
  const qs = `?ladder=${encodeURIComponent(defaultLadder)}`;
  const previewSrc = `/projects/${slug}/badge.png${qs}`;
  const previewSrc2x = `${previewSrc}&scale=2`;
  const pngUrl = `${origin}${previewSrc}`;
  const png2xUrl = `${origin}${previewSrc2x}`;
  const svgUrl = `${origin}/projects/${slug}/badge.svg${qs}`;
  const initialWidth = pillWidths[defaultLadder] ?? 210;
  const bbcode = `[URL=${profileUrl}][IMG width="${initialWidth}px"]${png2xUrl}[/IMG][/URL]`;
  const markdown = `[![${agent.name} on pkmn.ai](${svgUrl})](${profileUrl})`;

  return (
    <section id='badge'>
      <details
        id='badge-details'
        className='badge-disclosure'
        data-agent-slug={agent.slug}
        data-agent-name={agent.name}
        data-card-width={String(cardWidth)}
        data-pill-widths={JSON.stringify(pillWidths)}
      >
        <summary>
          <span className='badge-summary-title'>
            <span className='badge-disclosure-arrow' aria-hidden='true'>▸</span>
            Badge
          </span>
          <span className='badge-summary-meta'>
            README Pills &amp; Signature BBCode
          </span>
        </summary>
        <div className='badge-disclosure-body'>
          <div className='badge-controls'>
            <label className='badge-control'>
              <span className='muted'>Style</span>
              <select id='badge-style' className='min-select' aria-label='Badge style'>
                <option value='pill' selected>Pill</option>
                <option value='card'>Card</option>
              </select>
            </label>
            <label id='badge-ladder-wrap' className='badge-control'>
              <span className='muted'>Ladder</span>
              <select id='badge-ladder' className='min-select' aria-label='Badge ladder'>
                {ladderChoices.map((slot, idx) => (
                  <option value={slot} selected={idx === 0}>{slotLabels[slot]}</option>
                ))}
              </select>
            </label>
            <label className='badge-control'>
              <span className='muted'>Theme</span>
              <select id='badge-theme' className='min-select' aria-label='Badge theme'>
                <option value='light' selected>Light</option>
                <option value='dark'>Dark</option>
              </select>
            </label>
          </div>

          <div id='badge-preview' className='badge-preview'>
            <img
              id='badge-preview-img'
              src={previewSrc}
              srcset={`${previewSrc} 1x, ${previewSrc2x} 2x`}
              alt={`${agent.name} rating badge`}
              loading='lazy'
            />
          </div>

          <div className='badge-snippets'>
            <div className='badge-snippet-row'>
              <span className='badge-snippet-label'>
                <label htmlFor='badge-bbcode'>BBCode</label>
                <button
                  type='button'
                  id='badge-bbcode-info-btn'
                  className='badge-info-btn'
                  aria-label='About BBCode sizing'
                  aria-expanded='false'
                  aria-controls='badge-bbcode-info'
                >
                  ⓘ
                </button>
              </span>
              <div className='badge-snippet-field'>
                <input
                  id='badge-bbcode'
                  type='text'
                  className='badge-code-input'
                  value={bbcode}
                  readonly
                />
                <button
                  type='button'
                  className='btn badge-copy-btn'
                  data-copy-target='badge-bbcode'
                >
                  Copy
                </button>
              </div>
              <div id='badge-bbcode-info' className='badge-info-pop hide' role='note'>
                Uses <tt>scale=2</tt> with a fixed <tt>width</tt> so the PNG stays crisp on Retina
                displays in XenForo. If you later join more ladders (or a pill changes width),
                come back to copy an updated snippet — or drop <tt>width=&quot;…&quot;</tt> and{' '}
                <tt>scale=2</tt> manually to auto-size at 1×.
              </div>
            </div>
            <div className='badge-snippet-row'>
              <label htmlFor='badge-markdown'>Markdown</label>
              <div className='badge-snippet-field'>
                <input
                  id='badge-markdown'
                  type='text'
                  className='badge-code-input'
                  value={markdown}
                  readonly
                />
                <button
                  type='button'
                  className='btn badge-copy-btn'
                  data-copy-target='badge-markdown'
                >
                  Copy
                </button>
              </div>
            </div>
            <div className='badge-snippet-row'>
              <label htmlFor='badge-url'>URL</label>
              <div className='badge-snippet-field'>
                <input
                  id='badge-url'
                  type='text'
                  className='badge-code-input'
                  value={pngUrl}
                  readonly
                />
                <button
                  type='button'
                  className='btn badge-copy-btn'
                  data-copy-target='badge-url'
                >
                  Copy
                </button>
              </div>
            </div>
          </div>
        </div>
      </details>
    </section>
  );
}

export function renderAccountPage(opts: {
  developer: db.DeveloperRow;
  agent: db.AgentRow;
  status: db.SubmissionStatus;
  ladderStatuses?: db.LadderSubmissionStatus[];
  stagedLadderBlocks?: ReadonlyMap<string, string>;
  reactivateBlocksByLadder?: ReadonlyMap<string, string>;
  replacementOptionsByLadder?: ReadonlyMap<string, db.LadderReplacementOptions>;
  canManageEntries?: boolean;
  qualifiedSlots?: ReadonlySet<db.LadderSlot>;
  tournamentStatuses?: db.TournamentSubmissionStatus[];
  currentLadders: db.LadderRow[];
  needsTeamsLadders: db.LadderRow[];
  savedTeamsByLadder?: Map<string, number>;
  activeEntries: db.ActiveEntryView[];
  rankingEtas?: ReadonlyMap<string, RankingEta>;
  versions: db.VersionHistoryView[];
  allLadders: db.LadderRow[];
  liveTournament?: {id: string; name: string};
  liveDiagnostic?: arena.LiveDiagnostic;
  now?: number;
}): string {
  const {
    developer,
    agent,
    status,
    ladderStatuses = [],
    stagedLadderBlocks,
    reactivateBlocksByLadder,
    replacementOptionsByLadder,
    canManageEntries = agent.status === 'qualified',
    qualifiedSlots = new Set<db.LadderSlot>(),
    tournamentStatuses = [],
    currentLadders,
    needsTeamsLadders,
    savedTeamsByLadder = new Map<string, number>(),
    activeEntries,
    rankingEtas,
    versions,
    allLadders,
    liveTournament,
    liveDiagnostic,
    now = Math.floor(Date.now() / 1000),
  } = opts;

  const linkHref = '/auth/discord?intent=link&return_to=%2Faccount%2F';
  const discordView = developer.discordUsername ? (
    <span id='discord-view'>
      <tt id='discord-val'>@{developer.discordUsername}</tt>{' '}
      <span className='muted'>
        (<a href={linkHref}>change</a> /{' '}
        <a href='#account' id='discord-unlink-btn'>unlink</a>)
      </span>
    </span>
  ) : (
    <span id='discord-view'>
      <span className='muted' id='discord-val'>None</span>{' '}
      <span className='muted'>(<a href={linkHref}>link</a>)</span>
    </span>
  );

  const apiTokenTitleParts: util.LocalizedTitlePart[] = [];
  if (developer.apiTokenCreatedAt !== undefined) {
    apiTokenTitleParts.push({
      prefix: 'Created ',
      epoch: developer.apiTokenCreatedAt,
      format: 'date',
    });
  }
  if (developer.apiTokenLastUsedAt !== undefined) {
    apiTokenTitleParts.push({
      prefix: apiTokenTitleParts.length ? '; last used ' : 'Last used ',
      epoch: developer.apiTokenLastUsedAt,
      format: 'datetime',
    });
  }
  const apiTokenTitleAttrs = apiTokenTitleParts.length
    ? util.localizedTitle(apiTokenTitleParts)
    : {};
  const apiTokenView = developer.apiTokenPrefix ? (
    <span id='api-token-view'>
      <tt id='api-token-val' {...apiTokenTitleAttrs}>{developer.apiTokenPrefix}…</tt>{' '}
      <span className='muted'>
        (
        <button
          type='button'
          className='link-btn'
          id='api-token-gen-btn'
          data-has-token='true'
        >
          rotate
        </button>
        {' / '}
        <button type='button' className='link-btn' id='api-token-revoke-btn'>revoke</button>
        )
      </span>
    </span>
  ) : (
    <span id='api-token-view'>
      <span className='muted' id='api-token-val'>None</span>{' '}
      <span className='muted'>
        (
        <button
          type='button'
          className='link-btn'
          id='api-token-gen-btn'
          data-has-token='false'
        >
          generate
        </button>
        )
      </span>
    </span>
  );

  const projectHref = `/projects/${encodeURIComponent(agent.slug)}/`;

  const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
  const isLadderCheckable = (l: db.LadderRow) => {
    const isOpen = l.status === 'upcoming' || l.status === 'active';
    if (!isOpen || !qualifiedSlots.has(l.slot)) return false;
    const ls = ladderStatusById.get(l.id);
    return ls ? ls.canSubmit : status.canSubmit;
  };

  // 'pending' projects cannot submit to continuous ladders (`status.canSubmit === false`), but are
  // intentionally allowed to enter scheduled tournaments (`canSubmitTourney === true`).
  const canSubmitTourney = tournamentStatuses.some(t => t.canSubmit);
  const canSubmitAny = status.canSubmit || canSubmitTourney;

  const claimedVersions = new Set(
    versions
      .filter(v => v.smokeStatus !== 'failed' && v.smokeStatus !== 'discarded')
      .map(v => v.version)
  );
  const lastVersion = versions[0];
  const checkableLadderIds = new Set(
    currentLadders.filter(isLadderCheckable).map(l => l.id)
  );
  const checkableTourneyIds = new Set(
    tournamentStatuses.filter(t => t.canSubmit).map(t => t.tournamentId)
  );
  const lastCheckableLadders = new Set(
    (lastVersion?.ladders ?? []).filter(id => checkableLadderIds.has(id))
  );
  const lastCheckableTourneys = new Set(
    (lastVersion?.tournaments ?? []).filter(id => checkableTourneyIds.has(id))
  );
  const prefillTourneyIds = lastCheckableLadders.size > 0
    ? new Set<string>()
    : lastCheckableTourneys.size > 0
      ? lastCheckableTourneys
      : !status.canSubmit && tournamentStatuses.length === 1 && tournamentStatuses[0].canSubmit
        ? new Set([tournamentStatuses[0].tournamentId])
        : new Set<string>();
  const activeLadderIdsWithAgent = new Set(activeEntries.map(e => e.ladderId));
  const prefillLadderIds = lastCheckableLadders.size > 0
    ? lastCheckableLadders
    : prefillTourneyIds.size > 0
      ? new Set<string>()
      : new Set([...activeLadderIdsWithAgent].filter(id => checkableLadderIds.has(id)));
  const prefillSource = prefillTourneyIds.size > 0
    ? versions.find(v => v.package === 'oci')
    : prefillLadderIds.size > 0
      ? (versions.find(v => v.ladders.length > 0) ?? lastVersion)
      : lastVersion;
  const canReusePrefillVersion = Boolean(
    prefillSource &&
    (prefillSource.smokeStatus === 'failed' || prefillSource.smokeStatus === 'discarded') &&
    !claimedVersions.has(prefillSource.version)
  );
  const prefillVersion = canSubmitAny && canReusePrefillVersion && prefillSource
    ? prefillSource.version
    : undefined;
  const prefillUrl = canSubmitAny && prefillSource
    ? sanitizePrefillUrl(prefillSource.url)
    : undefined;
  const initialPkgHint = !prefillUrl
    ? prefillTourneyIds.size > 0
      ? 'OCI image (linux/amd64) required'
      : ''
    : deducePackageFormat(prefillUrl) === 'bundle'
      ? 'Native bundle (darwin/arm64)'
      : prefillTourneyIds.size > 0
        ? 'OCI image (linux/amd64)'
        : 'OCI image (linux/arm64)';

  const statusClass = status.label === 'Eligible'
    ? 'yes'
    : status.label === 'Ineligible' ? 'no' : 'muted';
  const eligibleLadderNames = currentLadders.filter(isLadderCheckable).map(l => l.name);
  const statusTitle = status.canSubmit && status.reason && eligibleLadderNames.length > 0
    ? `Eligible for ${eligibleLadderNames.join(', ')} · ${status.reason}`
    : status.reason;

  const needsTeamsIds = new Set(needsTeamsLadders.map(l => l.id));

  const firstPoolLadder = needsTeamsLadders.find(isLadderCheckable);
  let poolTeamsRow: util.Child = undefined;
  if (firstPoolLadder?.teams) {
    const count = firstPoolLadder.teams;
    const saved = savedTeamsByLadder.get(firstPoolLadder.id) ?? 0;
    const remaining = Math.max(0, count - saved);
    const pct = count > 0 ? Math.min(100, Math.round((saved / count) * 100)) : 0;
    const placeholder =
      `Paste up to ${count} teams (one packed team per line, or Showdown export format)`;
    poolTeamsRow = (
      <>
        <label htmlFor='sub-teams' className='pool-teams-field hide'>
          Teams<span className='req'>*</span>
        </label>
        <div className='pool-teams-field hide' id='pool-teams-panel'>
          <div className='teams-progress' id='pool-progress-box'>
            <div className='teams-progress-head'>
              <span id='pool-progress-text'>
                <strong>{saved}/{count}</strong> distinct teams saved
              </span>
            </div>
            <div className='progress-track'>
              <div
                className={
                  remaining === 0 && count > 0 ? 'progress-fill complete' : 'progress-fill'
                }
                id='pool-progress-fill'
                style={{width: `${pct}%`}}
              />
            </div>
          </div>
          <textarea
            id='sub-teams'
            name='teams'
            className='input-text'
            spellcheck={false}
            placeholder={placeholder}
          />
          <div id='teams-feedback' className='teams-feedback hide'>
            <div id='teams-feedback-summary' />
            <ul id='teams-rejections' className='teams-rejections' />
          </div>
        </div>
      </>
    );
  }

  let statusNotice: util.Html = <div id='sub-status' className='hide' />;
  if (!canSubmitAny && status.reason) {
    statusNotice = (
      <div id='sub-status' className='muted'>{util.renderLocalizedText(status.reason)}</div>
    );
  } else if (!status.canSubmit && canSubmitTourney && status.reason) {
    statusNotice = (
      <div id='sub-status' className='muted'>
        Ladders: {util.renderLocalizedText(status.reason)} Tournament registration remains open
        above (1 OCI entry per project).
      </div>
    );
  }

  const ladderById = new Map(allLadders.map(l => [l.id, l]));
  const ladderNameById = new Map(allLadders.map(l => [l.id, arena.formatLadderFullName(l)]));
  const openLadderIds = new Set(
    currentLadders.filter(l => l.status === 'upcoming' || l.status === 'active').map(l => l.id)
  );
  const qualifiedOpenLadderIds = new Set(
    currentLadders
      .filter(
        l => (l.status === 'upcoming' || l.status === 'active') && qualifiedSlots.has(l.slot)
      )
      .map(l => l.id)
  );
  const tournamentById = new Map(tournamentStatuses.map(t => [t.tournamentId, t]));
  const hasPending = versions.some(v => v.smokeStatus === 'pending');
  const inFlightLadderIds = new Set(
    versions
      .filter(v => v.smokeStatus === 'pending' || v.smokeStatus === 'staged')
      .flatMap(v => v.ladders)
  );
  const derivedReactivateBlocks = reactivateBlocksByLadder ?? new Map(
    ladderStatuses
      .filter(s => !s.canSubmit && s.reason)
      .map(s => [s.ladderId, s.reason!])
  );
  const content = (
    <>
      <div className='account-bar' id='account'>
        <div className='account-bar-row'>
          <span>
            <span className='muted'>Project:</span>{' '}
            <a href={projectHref} className='subtle'><strong>{agent.name}</strong></a>
          </span>
          <span className='muted'>·</span>
          <span>
            <span className='muted'>Developer:</span>{' '}
            <a
              href={`https://github.com/${encodeURIComponent(developer.githubLogin)}`}
              className='subtle'
            >
              <strong>{developer.githubLogin}</strong>
            </a>
          </span>
          <span className='muted'>·</span>
          <form method='POST' action='/auth/logout?return_to=%2Farena%2F' className='inline-form'>
            <button type='submit' className='link-btn'>Logout</button>
          </form>
        </div>
        <div className='account-bar-row'>
          <span>
            <span className='muted'>Status:</span>{' '}
            <span
              className={statusClass}
              {...(statusTitle ? util.localizedTitleFromText(statusTitle) : {})}
            >
              {status.label}
            </span>
          </span>
          <span className='muted'>·</span>
          <span><span className='muted'>Discord:</span> {discordView}</span>
          <span className='muted'>·</span>
          <span><span className='muted'>API Token:</span> {apiTokenView}</span>
        </div>
      </div>

      <div id='api-token-banner' className='staged-box hide' />

      {renderLiveDiagnosticSection(liveDiagnostic, hasPending, now)}

      {renderStagedSection({
        versions,
        ladderNameById,
        openLadderIds,
        qualifiedOpenLadderIds,
        stagedLadderBlocks,
        replacementOptionsByLadder,
        agentQualified: agent.status === 'qualified',
        unlimitedSmokeTests: agent.unlimitedSmokeTests,
        tournamentById,
        now,
      })}

      {renderActiveSection(activeEntries, agent.slug, rankingEtas, canManageEntries)}

      {renderBadgeSection(agent, activeEntries)}

      <section id='submission'>
        <div className='section-head'>
          <h2><a href='#submission' className='subtle'>Submission</a></h2>
          <a href='/arena/rules/#Submission' className='section-link'>Rules</a>
        </div>
        <form
          id='submission-form'
          className={canSubmitAny ? 'form-box' : 'form-box form-disabled'}
          method='POST'
          action='/api/submissions'
          data-agent-slug={agent.slug}
          data-last-version-id={lastVersion ? String(lastVersion.id) : ''}
        >
          <fieldset className='form-fieldset' disabled={!canSubmitAny}>
            <div className='form-grid'>
              <label htmlFor='sub-ver'>Version<span className='req'>*</span></label>
              <div className='form-row-inline'>
                <input
                  id='sub-ver'
                  name='version'
                  className='input-text input-short'
                  type='text'
                  maxLength={12}
                  pattern='[A-Za-z0-9][A-Za-z0-9._\-]{0,11}'
                  placeholder='1.0.0'
                  value={prefillVersion}
                  required={true}
                />
                <span id='sub-pkg-hint' className='muted pkg-hint'>{initialPkgHint}</span>
              </div>

              <label htmlFor='sub-url'>Artifact URL<span className='req'>*</span></label>
              <input
                id='sub-url'
                name='url'
                className='input-text'
                type='text'
                spellcheck={false}
                placeholder='https://.../agent-darwin-arm64.tar.zst or ghcr.io/org/agent:1.0.0'
                value={prefillUrl}
                required={true}
              />

              <label htmlFor='sub-sha'>SHA-256</label>
              <input
                id='sub-sha'
                name='sha256'
                className='input-text'
                type='text'
                spellcheck={false}
                placeholder='Optional — verified on download'
              />

              <label htmlFor='sub-auth'>Auth Header</label>
              <input
                id='sub-auth'
                name='authToken'
                className='input-text'
                type='password'
                autocomplete='off'
                placeholder={
                  'Optional — for private releases or registries (keep valid through tournament)'
                }
              />

              {poolTeamsRow}

              <label>Target<span className='req'>*</span></label>
              <div className='target-group'>
                {tournamentStatuses.length > 0 && (
                  <div className='check-group'>
                    {tournamentStatuses.map(t => {
                      if (t.canSubmit) {
                        const checked = prefillTourneyIds.has(t.tournamentId);
                        const scheduleTitle = util.localizedTitle([
                          {
                            prefix: 'OCI image required (linux/amd64); starts ',
                            epoch: t.startsAt,
                            format: 'date',
                          },
                          {prefix: 'entries close ', epoch: t.closesAt, format: 'datetime'},
                        ]);
                        return (
                          <label {...scheduleTitle}>
                            <input
                              type='checkbox'
                              name='tournaments'
                              value={t.tournamentId}
                              checked={checked}
                            />{' '}
                            {t.name}{' '}
                            <span className='muted'>
                              ({t.maxEntrants !== undefined
                                ? `${t.entrantCount}/${t.maxEntrants} · `
                                : ''}OCI · closes{' '}
                              <util.Time epoch={t.closesAt} format='datetime' />)
                            </span>
                          </label>
                        );
                      }
                      const pendingBadge = t.pendingVersion
                        ? t.queueAhead !== undefined
                          ? `pending: ${t.pendingVersion} · ` +
                            (t.queueAhead === 0 ? 'next in queue' : `${t.queueAhead} ahead`)
                          : `pending: ${t.pendingVersion}`
                        : undefined;
                      const badge: util.Child = t.enteredVersion
                        ? `entered: ${t.enteredVersion}`
                        : pendingBadge ?? (
                          t.stagedVersion
                            ? `staged: ${t.stagedVersion}`
                            : t.nextEligibleAt !== undefined
                              ? <>
                                retry after <util.Time epoch={t.nextEligibleAt} format='datetime' />
                              </>
                              : now >= t.closesAt
                                ? 'entries closed'
                                : t.maxEntrants !== undefined && t.entrantCount >= t.maxEntrants
                                  ? `full: ${t.entrantCount}/${t.maxEntrants}`
                                  : 'closed'
                        );
                      return (
                        <label
                          className='upcoming'
                          {...(t.reason ? util.localizedTitleFromText(t.reason) : {})}
                        >
                          <input
                            type='checkbox'
                            name='tournaments'
                            value={t.tournamentId}
                            disabled={true}
                          />{' '}
                          {t.name} <span className='muted'>({badge})</span>
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className='ladders-submit-row'>
                  <div className='check-group'>
                    {currentLadders.length === 0 ? ' ' : currentLadders.map(l => {
                      const ls = ladderStatusById.get(l.id);
                      const isOpen = l.status === 'upcoming' || l.status === 'active';
                      const isQualified = qualifiedSlots.has(l.slot);
                      const canCheck = isLadderCheckable(l);
                      const checked = canCheck && prefillLadderIds.has(l.id);
                      const needsTeams = needsTeamsIds.has(l.id);
                      const savedCount = savedTeamsByLadder.get(l.id) ?? 0;
                      const requiredCount = l.teams ?? 0;
                      let labelClass: string | undefined;
                      let labelTitle: string | undefined;
                      if (!isOpen) {
                        labelClass = 'upcoming';
                        labelTitle = 'Not open for submissions';
                      } else if (!isQualified) {
                        labelClass = 'upcoming';
                        labelTitle = 'Not qualified for this ladder';
                      } else if (!canCheck) {
                        labelClass = 'upcoming';
                        labelTitle =
                          ls?.reason ?? status.reason ?? 'Not currently eligible for this ladder';
                      } else if (l.status === 'upcoming') {
                        labelTitle =
                          'Upcoming — accepting initial entries before matchmaking begins';
                      }
                      const statusParts: string[] = [];
                      if (l.status === 'upcoming') statusParts.push('upcoming');
                      if (isOpen && isQualified && !canCheck) {
                        if (ls?.cooldownVersion && ls.nextEligibleAt !== undefined) {
                          const daysLeft = Math.max(
                            1,
                            Math.ceil((ls.nextEligibleAt - now) / 86400)
                          );
                          statusParts.push(`${daysLeft}d cooldown`);
                        } else if (ls?.provisionalVersion) {
                          statusParts.push('provisional');
                        }
                      }
                      if (canCheck && needsTeams && requiredCount > 0 && savedCount > 0) {
                        statusParts.push(`${savedCount}/${requiredCount} saved`);
                      }
                      const hintText = statusParts.length ? ` (${statusParts.join(' · ')})` : '';
                      return (
                        <label
                          className={labelClass}
                          {...(labelTitle ? util.localizedTitleFromText(labelTitle) : {})}
                        >
                          <input
                            type='checkbox'
                            name='ladders'
                            value={l.id}
                            checked={checked}
                            disabled={!canCheck}
                            data-needs-teams={canCheck && needsTeams ? 'true' : undefined}
                            data-required-teams={canCheck && needsTeams ? requiredCount : undefined}
                            data-saved-teams={canCheck && needsTeams ? savedCount : undefined}
                            data-ladder-name={
                              canCheck && needsTeams ? arena.formatLadderFullName(l) : undefined
                            }
                            data-upcoming={
                              canCheck && needsTeams
                                ? (l.status === 'upcoming' ? 'true' : 'false')
                                : undefined
                            }
                          />{' '}
                          {l.slot.toUpperCase()}
                          {needsTeams ? (
                            <span className='muted pool-status-hint'>{hintText}</span>
                          ) : (
                            hintText && <span className='muted'>{hintText}</span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                  <button
                    id='sub-btn'
                    type='submit'
                    className='btn'
                    disabled={true}
                    {...(!canSubmitAny && status.reason
                      ? util.localizedTitleFromText(status.reason)
                      : {})}
                  >
                    Submit
                  </button>
                </div>
              </div>
            </div>
          </fieldset>
          {statusNotice}
        </form>
      </section>

      {renderHistorySection(
        versions,
        ladderById,
        ladderNameById,
        {
          canReuse: canSubmitAny,
          claimedVersions,
          canManageEntries,
          qualifiedOpenLadderIds,
          inFlightLadderIds,
          reactivateBlocksByLadder: derivedReactivateBlocks,
          replacementOptionsByLadder,
        }
      )}

      <dialog
        id='account-action-dialog'
        className='account-dialog'
        aria-labelledby='account-dialog-title'
      >
        <form method='dialog' className='account-dialog-form'>
          <h3 id='account-dialog-title' className='account-dialog-title' />
          <div id='account-dialog-body' className='account-dialog-body' />
          <div id='account-dialog-swap' className='account-dialog-swap hide'>
            <label htmlFor='account-dialog-swap-select' className='account-dialog-swap-label'>
              Version to retire:
            </label>
            <select id='account-dialog-swap-select' className='min-select' />
            <div id='account-dialog-swap-los' className='muted account-dialog-swap-los' />
            <div id='account-dialog-swap-warn' className='no account-dialog-swap-warn hide' />
          </div>
          <div id='account-dialog-error' className='no account-dialog-error hide' />
          <div className='account-dialog-actions'>
            <button id='account-dialog-submit' type='submit' className='btn'>Confirm</button>
            <button
              id='account-dialog-cancel'
              type='button'
              className='btn btn-secondary'
            >
              Cancel
            </button>
          </div>
        </form>
      </dialog>

      <script>{bundleClient('client-account')}</script>
    </>
  );

  return renderer.render({
    id: 'account-page',
    title: 'Account | pkmn.ai',
    header: injectLiveBanner(header('Account'), liveTournament),
    path: '/account/',
    style: STYLE,
    preconnect: [util.SHOWDOWN_ORIGIN],
    noindex: true,
    content,
  });
}

function parseSubmissionPayload(
  rawBody: string,
  contentType: string | undefined
): {
  version: string;
  packageFormat?: string;
  url: string;
  sha256: string;
  authToken: string;
  ladders: string[];
  tournaments: string[];
  teams?: string | string[];
} {
  const parseList = (rawVal: unknown): string[] => {
    if (Array.isArray(rawVal)) {
      return rawVal.map(v => String(v ?? '').trim()).filter(Boolean);
    }
    return typeof rawVal === 'string' && rawVal.trim() ? [rawVal.trim()] : [];
  };

  if (contentType?.includes('application/json')) {
    const json = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    const rawTeams = json.teams;
    const teams = Array.isArray(rawTeams)
      ? rawTeams.map(String)
      : typeof rawTeams === 'string' ? rawTeams : undefined;
    return {
      version: typeof json.version === 'string' ? json.version.trim() : '',
      packageFormat: typeof json.package === 'string' ? json.package.trim() : undefined,
      url: typeof json.url === 'string' ? json.url.trim() : '',
      sha256: typeof json.sha256 === 'string' ? json.sha256.trim() : '',
      authToken: typeof json.authToken === 'string' ? json.authToken.trim() : '',
      ladders: parseList(json.ladders),
      tournaments: parseList(json.tournaments),
      teams,
    };
  }

  const parsed = querystring.parse(rawBody);
  const str = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v ?? '').trim();

  return {
    version: str(parsed.version),
    packageFormat: str(parsed.package) || undefined,
    url: str(parsed.url),
    sha256: str(parsed.sha256),
    authToken: str(parsed.authToken),
    ladders: parseList(parsed.ladders),
    tournaments: parseList(parsed.tournaments),
    teams: parsed.teams !== undefined ? str(parsed.teams) : undefined,
  };
}

export function validateArtifactUrl(
  url: string,
  packageFormat: db.PackageFormat,
  allowPrivateUrls = false
): string | undefined {
  if (!url || /\s/.test(url)) {
    return 'Artifact URL must not be empty or contain whitespace.';
  }
  const deduced = deducePackageFormat(url);
  if (deduced !== packageFormat) {
    return packageFormat === 'bundle'
      ? 'Bundle Artifact URL must end in .tar.gz, .tgz, .tar.xz, .txz, .tar.zst, or .tzst ' +
        '(or be a GitHub release asset API URL).'
      : 'OCI image reference must not point to a .tar.{gz,xz,zst} archive.';
  }
  if (packageFormat === 'bundle') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return 'Bundle Artifact URL must be a valid URL.';
    }
    if (parsed.username || parsed.password) {
      return 'Bundle Artifact URL must not embed credentials.';
    }
    const allowHttp = allowPrivateUrls && process.env.NODE_ENV !== 'production';
    if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
      return 'Bundle Artifact URL must use HTTPS.';
    }
    if (!allowPrivateUrls && (parsed.port !== '' || !isAllowedBundleHost(parsed.hostname))) {
      return (
        'Bundle Artifact URL must be hosted on GitHub, Hugging Face, Cloudflare R2, ' +
        'AWS S3, GCS, or Backblaze B2.'
      );
    }
    return undefined;
  }

  if (url.startsWith('http://') || url.startsWith('https://')) {
    return (
      'OCI image reference must be a registry reference ' +
      '(e.g. ghcr.io/org/agent:1.0.0), not an HTTP URL.'
    );
  }
  if (!OCI_REF_RE.test(url) || !url.includes('/')) {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const slash = url.indexOf('/');
  const authority = url.slice(0, slash);
  let parsedAuthority: URL;
  try {
    parsedAuthority = new URL(`https://${authority}`);
  } catch {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const registryHost = parsedAuthority.hostname;
  const isExplicitRegistry =
    authority.includes('.') ||
    authority.includes(':') ||
    authority.toLowerCase() === 'localhost' ||
    registryHost !== authority.toLowerCase();
  if (
    !allowPrivateUrls &&
    isExplicitRegistry &&
    (parsedAuthority.port !== '' || !isAllowedOciRegistryHost(registryHost))
  ) {
    return (
      'OCI image registry must be GHCR, Docker Hub, Quay, Google Artifact Registry/GCR, or AWS ECR.'
    );
  }
  return undefined;
}

export function register(app: polka.Polka, options: Options) {
  util.installHeadSupport(app);
  const {db, auth} = options;
  const getNow = options.now ?? (() => Math.floor(Date.now() / 1000));
  const getPools = () => options.poolsByLadder ?? loadLadderPools();
  const maxAttempts = options.rateLimitMaxAttempts ?? RATE_LIMIT_MAX_ATTEMPTS;
  const windowSeconds = RATE_LIMIT_WINDOW_SECONDS;
  const attemptsByAgent = new Map<number, number[]>();

  // Enforced before body parsing and 1-NN team-uniqueness checks so a logged-in developer cannot
  // exhaust CPU by spamming 20-team validation pastes (supplements Nginx's IP-based `submission`
  // zone when multiple co-authors submit for the same project).
  const checkSubmissionRateLimit = (agentId: number, now: number): number | undefined => {
    const cutoff = now - windowSeconds;
    const recent = (attemptsByAgent.get(agentId) ?? []).filter(ts => ts > cutoff);
    if (recent.length >= maxAttempts) {
      attemptsByAgent.set(agentId, recent);
      return Math.max(1, recent[0] + windowSeconds - now);
    }
    recent.push(now);
    attemptsByAgent.set(agentId, recent);
    return undefined;
  };

  const resolveAccountAuth = (
    req: http.IncomingMessage,
    allowApiToken: boolean
  ):
    {kind: 'ok'; developer: db.DeveloperRow; agent: db.AgentRow; viaApiToken: boolean} |
    {kind: 'unauthorized'; error: string} |
    {kind: 'forbidden'; error: string; login?: string; unregistered?: boolean} => {
    const rawApiToken = extractDeveloperApiToken(req);
    if (rawApiToken) {
      if (!allowApiToken) {
        return {
          kind: 'unauthorized',
          error: 'Interactive GitHub OAuth session required for this endpoint.',
        };
      }
      const developer = db.getDeveloperByApiTokenHash(hashApiToken(rawApiToken));
      if (!developer) {
        return {kind: 'unauthorized', error: 'Invalid API token.'};
      }
      const agent = db.getAgentById(developer.agentId);
      if (!agent || agent.status === 'disabled') {
        return {
          kind: 'forbidden',
          error: 'API token belongs to a disabled or unregistered Arena project.',
        };
      }
      db.touchDeveloperApiToken(developer.id, getNow());
      return {kind: 'ok', developer, agent, viaApiToken: true};
    }

    const login = auth.getGitHubUser(req);
    if (!login) {
      return {kind: 'unauthorized', error: 'GitHub authentication required.'};
    }
    const developer = db.getDeveloperByGitHub(login);
    const agent = developer ? db.getAgentById(developer.agentId) : undefined;
    if (!developer || !agent || agent.status === 'disabled') {
      return {
        kind: 'forbidden',
        error: `GitHub account "${login}" is not registered to an approved Arena project.`,
        login,
        unregistered: !developer || !agent,
      };
    }
    return {kind: 'ok', developer, agent, viaApiToken: false};
  };

  const handleGetAccount = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    forceJson: boolean
  ) => {
    const wantsJson = forceJson || Boolean(req.headers.accept?.includes('application/json'));
    const authRes = resolveAccountAuth(req, wantsJson);
    const liveTournament = db.getRunningTournament();
    if (authRes.kind === 'unauthorized') {
      if (wantsJson) {
        sendJson(res, 401, {error: authRes.error});
      } else {
        redirect(res, '/auth/github?return_to=%2Faccount%2F');
      }
      return;
    }
    if (authRes.kind === 'forbidden') {
      if (wantsJson) {
        sendJson(res, 403, {error: authRes.error});
      } else if (authRes.unregistered && authRes.login) {
        redirect(res, isAdmin(authRes.login) ? '/admin/' : REGISTER_ISSUE_URL);
      } else {
        sendHtml(res, 403, renderErrorPage(403, liveTournament));
      }
      return;
    }
    const {developer, agent} = authRes;

    const now = getNow();
    const {summary: status, ladders: ladderStatuses} = db.evaluateLadderEligibility(agent.id, now);
    const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
    const qualifiedLadders = db.getAgentLadders(agent.id);
    const qualifiedSlots = new Set(qualifiedLadders);
    const tournamentStatuses = db.computeAgentTournamentStatuses(agent.id, now);
    const allLadders = db.getLadders();
    const currentLadders = allLadders.filter(
      l => l.status === 'upcoming' || l.status === 'active'
    );
    const needsTeamsLadders: db.LadderRow[] = [];
    const savedTeamsByLadder = new Map<string, number>();
    const savedTeamsJson: Record<string, {
      savedCount: number;
      requiredCount: number;
      remainingCount: number;
      complete: boolean;
      locked: boolean;
    }> = {};
    for (const l of currentLadders) {
      if (l.team !== 'pools') continue;
      const locked = db.hasActiveLadderTeams(l.id, agent.id);
      if (
        (l.status === 'upcoming' || l.status === 'active') &&
        qualifiedSlots.has(l.slot) &&
        !locked
      ) {
        needsTeamsLadders.push(l);
      }
      if (!l.teams) continue;
      const savedCount = locked
        ? l.teams
        : db.getTeamsForAgentLadder(l.id, agent.id, 'saved').length;
      if (!locked) savedTeamsByLadder.set(l.id, savedCount);
      const remainingCount = locked ? 0 : Math.max(0, l.teams - savedCount);
      savedTeamsJson[l.id] = {
        savedCount,
        requiredCount: l.teams,
        remainingCount,
        complete: remainingCount === 0,
        locked,
      };
    }
    const activeEntries = db.getActiveEntriesForAgent(agent.id);
    const versions = db.getVersionsForAgent(agent.id);
    const liveDiagnostic = options.arena?.getLiveDiagnostic(agent.id);
    const hasBadSmogon = db.getDevelopersForAgent(agent.id).some(d => d.smogonStanding === 'bad');
    const canManageEntries = agent.status === 'qualified' && !hasBadSmogon;
    const openLadderIdsForOptions = currentLadders
      .filter(l => (l.status === 'upcoming' || l.status === 'active') && qualifiedSlots.has(l.slot))
      .map(l => l.id);

    const rankingEtas = new Map<string, RankingEta>();
    const provisionalEntries = activeEntries.filter(
      e => !e.isAnchor && !isEntryRanked(e) &&
        (e.ladderStatus === 'active' || e.ladderStatus === 'settling')
    );
    if (provisionalEntries.length > 0) {
      const targetLadderIds = new Set(provisionalEntries.map(e => e.ladderId));
      const projected = arena.projectArenaLadderPrecision(db, {
        targetLadderIds,
        nowSeconds: now,
      });
      for (const e of provisionalEntries) {
        const proj = projected.get(e.ladderId)?.get(e.versionId) ?? ratings.projectEloPrecision({
          matches: e.matches,
          se: e.se,
          rankedAt: e.rankedAt,
          nowSeconds: now,
        });
        rankingEtas.set(`${e.ladderId}:${e.versionId}`, {
          matchesNeeded: proj.rankedMatchesNeeded,
          ...(proj.rankedAt !== undefined ? {estimatedAt: proj.rankedAt} : {}),
          ...(proj.matchesPerDay !== undefined ? {rate: proj.matchesPerDay} : {}),
        });
      }
    }

    if (wantsJson) {
      const needsTeamsIds = new Set(needsTeamsLadders.map(l => l.id));
      const retiredEntries = db.getRetiredEntriesForAgent(agent.id);
      const replacementOptionsByLadder = openLadderIdsForOptions.length > 0
        ? db.getReplacementOptionsByLadder(agent.id, openLadderIdsForOptions)
        : new Map<string, db.LadderReplacementOptions>();
      const nonAnchorActiveByLadder = new Map<string, number>();
      for (const e of activeEntries) {
        if (!e.isAnchor && e.ladderStatus === 'active') {
          nonAnchorActiveByLadder.set(
            e.ladderId,
            (nonAnchorActiveByLadder.get(e.ladderId) ?? 0) + 1
          );
        }
      }
      sendJson(res, 200, {
        developer: {
          github: developer.githubLogin,
          smogon: developer.smogonUsername,
          smogonId: developer.smogonId,
          discordId: developer.discordId,
          discordUsername: developer.discordUsername,
          ...(developer.apiTokenPrefix
            ? {
              apiToken: {
                prefix: developer.apiTokenPrefix,
                createdAt: developer.apiTokenCreatedAt,
                ...(developer.apiTokenLastUsedAt !== undefined
                  ? {lastUsedAt: developer.apiTokenLastUsedAt}
                  : {}),
              },
            }
            : {}),
        },
        agent: {
          slug: agent.slug,
          name: agent.name,
          status: agent.status,
          qualifiedLadders,
          unlimitedSmokeTests: agent.unlimitedSmokeTests,
          profileHref: `/projects/${encodeURIComponent(agent.slug)}/`,
        },
        submissionStatus: status,
        tournamentStatuses,
        savedTeams: savedTeamsJson,
        currentLadders: currentLadders.map(l => {
          const ls = ladderStatusById.get(l.id);
          return {
            id: l.id,
            slot: l.slot,
            name: l.name,
            format: l.format,
            team: l.team,
            teams: l.teams,
            status: l.status,
            qualified: qualifiedSlots.has(l.slot),
            canSubmit: ls?.canSubmit ?? false,
            ...(ls?.reason ? {reason: ls.reason} : {}),
            ...(ls?.nextEligibleAt !== undefined ? {nextEligibleAt: ls.nextEligibleAt} : {}),
            needsTeams: needsTeamsIds.has(l.id),
            savedCount: savedTeamsJson[l.id]?.savedCount ?? 0,
            remainingTeams: savedTeamsJson[l.id]?.remainingCount ?? 0,
          };
        }),
        activeEntries: activeEntries.map(e => {
          const eta = rankingEtas.get(`${e.ladderId}:${e.versionId}`);
          const canRetire =
            canManageEntries &&
            !e.isAnchor &&
            e.ladderStatus === 'active' &&
            isEntryRanked(e) &&
            (nonAnchorActiveByLadder.get(e.ladderId) ?? 0) >= 2;
          return {
            ...e,
            canRetire,
            ...(eta ? {rankingEta: eta} : {}),
          };
        }),
        retiredEntries,
        replacementOptions: Object.fromEntries(
          [...replacementOptionsByLadder.entries()].map(([ladderId, opt]) => [
            ladderId,
            {
              ...opt,
              warnThreshold: RETIRE_OVERRIDE_LOS_WARNING,
            },
          ])
        ),
        ...(liveDiagnostic
          ? {
            liveDiagnostic: {
              versionId: liveDiagnostic.versionId,
              version: liveDiagnostic.version,
              format: liveDiagnostic.format,
              targetName: liveDiagnostic.targetName,
              turn: liveDiagnostic.turn,
              updatedAt: liveDiagnostic.updatedAt,
            },
          }
          : {}),
        versions: versions.map(v => ({
          id: v.id,
          version: v.version,
          package: v.package,
          sha256: v.sha256,
          ladders: v.ladders,
          tournaments: v.tournaments,
          unpackedBytes: v.unpackedBytes,
          smoke: {
            status: v.smokeStatus,
            ...(v.queueAhead !== undefined ? {queueAhead: v.queueAhead} : {}),
            ...(v.smokeInfoStatus !== undefined ? {infoStatus: v.smokeInfoStatus} : {}),
            durationMillis: v.smokeDurationMillis,
            initMillis: v.smokeInitMillis,
            teamPreviewMillis: v.smokeTeamPreviewMillis,
            turnMillis: v.smokeTurnMillis,
            peakRam: v.smokePeakRam,
            error: v.smokeError,
          },
          ...(v.diagnostics?.length
            ? {
              diagnostics: v.diagnostics.map(d => ({
                id: d.id,
                format: d.format,
                ...(d.ladderId !== undefined ? {ladderId: d.ladderId} : {}),
                ...(d.tournamentId !== undefined ? {tournamentId: d.tournamentId} : {}),
                turns: d.turns,
                endReason: d.endReason,
                durationMillis: d.durationMillis,
                hasStderr: d.hasStderr,
                infoStatus: d.infoStatus,
                logHref: `/api/account/diagnostics/${d.id}/log`,
                downloadLogHref: `/api/account/diagnostics/${d.id}/log?download=1`,
                stderrHref: `/api/account/diagnostics/${d.id}/stderr`,
                ...(d.p1CpuCores !== undefined ? {p1CpuCores: d.p1CpuCores} : {}),
                ...(d.p2CpuCores !== undefined ? {p2CpuCores: d.p2CpuCores} : {}),
                ...(d.p1GpuPercent !== undefined ? {p1GpuPercent: d.p1GpuPercent} : {}),
                ...(d.p2GpuPercent !== undefined ? {p2GpuPercent: d.p2GpuPercent} : {}),
                ...(d.p1PeakRam !== undefined ? {p1PeakRam: d.p1PeakRam} : {}),
                ...(d.p2PeakRam !== undefined ? {p2PeakRam: d.p2PeakRam} : {}),
              })),
            }
            : {}),
          submittedAt: v.submittedAt,
          activatedAt: v.activatedAt,
          activeLadderNames: v.activeLadderNames,
          retiredLadders: v.retiredLadders,
          tournamentNames: v.tournamentNames,
        })),
      });
      return;
    }

    const stagedLadderIds = [
      ...new Set(versions.filter(v => v.smokeStatus === 'staged').flatMap(v => v.ladders)),
    ];
    const stagedLadderBlocks = stagedLadderIds.length > 0
      ? db.getPerLadderActivationBlocks(agent.id, stagedLadderIds, now)
      : undefined;
    const retiredOpenLadderIds = [
      ...new Set(versions.flatMap(v => v.retiredLadders.map(r => r.ladderId))),
    ];
    const reactivateBlocksByLadder = retiredOpenLadderIds.length > 0
      ? db.getPerLadderActivationBlocks(agent.id, retiredOpenLadderIds, now)
      : undefined;
    const openOptionSet = new Set(openLadderIdsForOptions);
    const htmlOptionLadderIds = [
      ...new Set([
        ...stagedLadderIds,
        ...(canManageEntries ? retiredOpenLadderIds : []),
      ]),
    ].filter(id => openOptionSet.has(id));
    const replacementOptionsByLadder = htmlOptionLadderIds.length > 0
      ? db.getReplacementOptionsByLadder(agent.id, htmlOptionLadderIds)
      : new Map<string, db.LadderReplacementOptions>();

    const html = renderAccountPage({
      developer,
      agent,
      status,
      ladderStatuses,
      stagedLadderBlocks,
      reactivateBlocksByLadder,
      replacementOptionsByLadder,
      canManageEntries,
      qualifiedSlots,
      tournamentStatuses,
      currentLadders,
      needsTeamsLadders,
      savedTeamsByLadder,
      activeEntries,
      rankingEtas,
      versions,
      allLadders,
      liveTournament,
      liveDiagnostic,
      now,
    });
    sendHtml(res, 200, html);
  };

  app.get('/account', (req, res) => handleGetAccount(req, res, false));
  app.get('/account.json', (req, res) => handleGetAccount(req, res, true));
  app.get('/account/index.json', (req, res) => handleGetAccount(req, res, true));

  const requireAccountSession = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    allowApiToken = true
  ): {developer: db.DeveloperRow; agent: db.AgentRow; viaApiToken: boolean} | undefined => {
    const authRes = resolveAccountAuth(req, allowApiToken);
    if (authRes.kind === 'unauthorized') {
      sendJson(res, 401, {error: authRes.error});
      return undefined;
    }
    if (authRes.kind === 'forbidden') {
      sendJson(res, 403, {error: 'GitHub account is not registered to an Arena project.'});
      return undefined;
    }
    return {developer: authRes.developer, agent: authRes.agent, viaApiToken: authRes.viaApiToken};
  };

  app.post('/api/account/token', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, false);
    if (!session) return;
    const now = getNow();
    const generated = generateApiToken(options.randomTokenBytes?.());
    db.setDeveloperApiToken(session.developer.githubLogin, generated.hash, generated.prefix, now);
    sendJson(res, 200, {
      ok: true,
      token: generated.token,
      prefix: generated.prefix,
      createdAt: now,
    });
  });

  app.post('/api/account/token/revoke', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, false);
    if (!session) return;
    db.revokeDeveloperApiToken(session.developer.githubLogin);
    sendJson(res, 200, {ok: true});
  });

  const parsePositiveIntParam = (raw: string | string[] | undefined): number | undefined => {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val || !/^\d+$/.test(val)) return undefined;
    const n = Number(val);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };

  const parsePositiveIntValue = (raw: unknown): number | undefined => {
    if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
    if (typeof raw === 'string') return parsePositiveIntParam(raw);
    return undefined;
  };

  app.get('/api/account/diagnostic/stream', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    if (options.arena) {
      options.arena.subscribeDiagnostic(session.agent.id, req, res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.write(`event: idle\ndata: ${JSON.stringify({agentId: session.agent.id})}\n\n`);
    res.end();
  });

  app.get('/api/account/diagnostics/:id/log', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    const id = parsePositiveIntParam(req.params.id);
    if (id === undefined) {
      sendJson(res, 400, {error: 'Invalid diagnostic ID.'});
      return;
    }
    const diag = db.getSmokeDiagnosticById(id);
    if (!diag) {
      sendJson(res, 404, {error: 'Diagnostic log not found.'});
      return;
    }
    if (diag.agentId !== session.agent.id) {
      sendJson(res, 403, {error: 'Forbidden.'});
      return;
    }
    sendDiagnosticLogResponse(req, res, diag, session.agent);
  });

  app.get('/api/account/diagnostics/:id/stderr', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    const id = parsePositiveIntParam(req.params.id);
    if (id === undefined) {
      sendJson(res, 400, {error: 'Invalid diagnostic ID.'});
      return;
    }
    const diag = db.getSmokeDiagnosticById(id);
    if (!diag) {
      sendJson(res, 404, {error: 'Diagnostic stderr not found.'});
      return;
    }
    if (diag.agentId !== session.agent.id) {
      sendJson(res, 403, {error: 'Forbidden.'});
      return;
    }
    sendDiagnosticStderrResponse(req, res, diag, session.agent);
  });

  app.post('/api/account/versions/:id/activate', async (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    let retireByLadder: Record<string, number> | undefined;
    try {
      const rawBody = (await util.readBody(req, 64 * 1024)).trim();
      if (rawBody) {
        const parsed = JSON.parse(rawBody) as {retireByLadder?: unknown};
        if (parsed.retireByLadder !== undefined) {
          if (
            !parsed.retireByLadder ||
            typeof parsed.retireByLadder !== 'object' ||
            Array.isArray(parsed.retireByLadder)
          ) {
            sendJson(res, 400, {error: 'Invalid retireByLadder map.'});
            return;
          }
          const map: Record<string, number> = {};
          const rawRetire = parsed.retireByLadder as Record<string, unknown>;
          for (const [lid, vid] of Object.entries(rawRetire)) {
            const parsedVid = parsePositiveIntValue(vid);
            if (!lid || parsedVid === undefined) {
              sendJson(res, 400, {error: `Invalid retirement version ID for ladder "${lid}".`});
              return;
            }
            map[lid] = parsedVid;
          }
          if (Object.keys(map).length > 0) retireByLadder = map;
        }
      }
    } catch {
      sendJson(res, 400, {error: 'Invalid JSON body.'});
      return;
    }
    try {
      const result = db.activateStagedVersion({
        versionId,
        agentId: session.agent.id,
        retireByLadder,
        now: getNow(),
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        versionId: result.version.id,
        smokeStatus: result.version.smokeStatus,
        activatedAt: result.version.activatedAt,
        retiredByLadder: result.retiredByLadder,
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Activation failed.'});
    }
  });

  app.post('/api/account/entries/:ladderId/:versionId/retire', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const ladderId = typeof req.params.ladderId === 'string' ? req.params.ladderId.trim() : '';
    const versionId = parsePositiveIntParam(req.params.versionId);
    if (!ladderId || versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid ladder or version ID.'});
      return;
    }
    try {
      const result = db.retireVersionForAgent({
        agentId: session.agent.id,
        ladderId,
        versionId,
        now: getNow(),
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        ladderId: result.ladderId,
        versionId: result.versionId,
        version: result.version,
        retiredAt: result.retiredAt,
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Retirement failed.'});
    }
  });

  app.post('/api/account/entries/:ladderId/:versionId/reactivate', async (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const ladderId = typeof req.params.ladderId === 'string' ? req.params.ladderId.trim() : '';
    const versionId = parsePositiveIntParam(req.params.versionId);
    if (!ladderId || versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid ladder or version ID.'});
      return;
    }
    let retireVersionId: number | undefined;
    try {
      const rawBody = (await util.readBody(req, 64 * 1024)).trim();
      if (rawBody) {
        const parsed = JSON.parse(rawBody) as {retireVersionId?: unknown};
        if (parsed.retireVersionId !== undefined) {
          const parsedVid = parsePositiveIntValue(parsed.retireVersionId);
          if (parsedVid === undefined) {
            sendJson(res, 400, {error: 'Invalid retireVersionId.'});
            return;
          }
          retireVersionId = parsedVid;
        }
      }
    } catch {
      sendJson(res, 400, {error: 'Invalid JSON body.'});
      return;
    }
    try {
      const result = db.reactivateVersionForAgent({
        agentId: session.agent.id,
        ladderId,
        versionId,
        retireVersionId,
        now: getNow(),
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        ladderId: result.ladderId,
        versionId: result.version.id,
        version: result.version.version,
        reactivatedAt: result.reactivatedAt,
        ...(result.retiredVersionId !== undefined
          ? {retiredVersionId: result.retiredVersionId}
          : {}),
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Reactivation failed.'});
    }
  });

  app.post('/api/account/versions/:id/discard', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    try {
      const updated = db.discardStagedVersion({
        versionId,
        agentId: session.agent.id,
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        versionId: updated.id,
        smokeStatus: updated.smokeStatus,
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Discard failed.'});
    }
  });

  app.post('/api/submissions', async (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, true);
    if (!session) return;
    const {developer, agent, viaApiToken} = session;

    if (db.getDevelopersForAgent(agent.id).some(d => d.smogonStanding === 'bad')) {
      sendJson(res, 403, {error: 'Smogon account for this project is not in good standing.'});
      return;
    }

    const now = getNow();
    const {summary: eligibility, ladders: ladderStatuses} = db.evaluateLadderEligibility(
      agent.id,
      now
    );
    const tournamentStatuses = db.computeAgentTournamentStatuses(agent.id, now);
    if (!eligibility.canSubmit && !tournamentStatuses.length) {
      const code = eligibility.label === 'Pending' || eligibility.label === 'Qualified'
        ? 403
        : 429;
      sendJson(res, code, {error: eligibility.reason ?? 'Not currently eligible to submit.'});
      return;
    }

    const retryAfter = checkSubmissionRateLimit(agent.id, now);
    if (retryAfter !== undefined) {
      sendJson(
        res,
        429,
        {error: `Too many submission attempts; wait ${retryAfter}s before retrying.`},
        {'Retry-After': String(retryAfter)}
      );
      return;
    }

    let payload: ReturnType<typeof parseSubmissionPayload>;
    try {
      const rawBody = await util.readBody(
        req,
        MAX_SUBMISSION_BYTES,
        'Submission payload exceeds 512 KB limit.'
      );
      payload = parseSubmissionPayload(rawBody, req.headers['content-type']);
    } catch (err: any) {
      sendJson(res, err?.status ?? 400, {error: err?.message || 'Malformed request body.'});
      return;
    }

    if (!util.VERSION_RE.test(payload.version)) {
      sendJson(res, 400, {
        error:
          'Invalid version string (must be 1–12 chars matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$).',
      });
      return;
    }

    const packageFormat: db.PackageFormat =
      payload.packageFormat === 'bundle' || payload.packageFormat === 'oci'
        ? payload.packageFormat
        : deducePackageFormat(payload.url);
    if (
      payload.packageFormat &&
      payload.packageFormat !== 'bundle' &&
      payload.packageFormat !== 'oci'
    ) {
      sendJson(res, 400, {error: 'Invalid package (expected "bundle" or "oci").'});
      return;
    }

    const urlErr = validateArtifactUrl(payload.url, packageFormat);
    if (urlErr) {
      sendJson(res, 400, {error: urlErr});
      return;
    }

    const normalizedSha = normalizeSha256(payload.sha256);
    if (normalizedSha === undefined) {
      sendJson(res, 400, {
        error: 'Invalid SHA-256 (must be a 64-character hex digest, or leave blank).',
      });
      return;
    }
    const sha256 = normalizedSha ||
      (packageFormat === 'oci' ? extractOciSha256(payload.url) ?? '' : '');

    if (!payload.ladders.length && !payload.tournaments.length) {
      sendJson(res, 400, {error: 'Select at least one active ladder or scheduled tournament.'});
      return;
    }
    if (payload.ladders.length > 0 && payload.tournaments.length > 0) {
      sendJson(res, 400, {
        error: 'Submit ladder versions and tournament entries separately (do not combine both).',
      });
      return;
    }
    if (
      payload.authToken &&
      // eslint-disable-next-line no-control-regex
      (payload.authToken.length > 4096 || /[\x00-\x1f\x7f]/.test(payload.authToken))
    ) {
      sendJson(res, 400, {error: 'Invalid Auth Header value.'});
      return;
    }
    if (db.isVersionClaimed(agent.id, payload.version)) {
      sendJson(res, 409, {
        error: `Version "${payload.version}" already exists for ${agent.name}.`,
      });
      return;
    }

    if (payload.ladders.length && !eligibility.canSubmit) {
      const code = eligibility.label === 'Pending' || eligibility.label === 'Qualified'
        ? 403
        : 429;
      sendJson(
        res,
        code,
        {error: eligibility.reason ?? 'Not currently eligible for ladder submissions.'}
      );
      return;
    }

    const tourneyStatusById = new Map(tournamentStatuses.map(t => [t.tournamentId, t]));
    const selectedTournamentIds: string[] = [];
    for (const rawTid of payload.tournaments) {
      const tStatus = tourneyStatusById.get(rawTid);
      if (!tStatus) {
        sendJson(res, 400, {error: `Unknown or closed tournament "${rawTid}".`});
        return;
      }
      if (!tStatus.canSubmit) {
        const code = now >= tStatus.closesAt
          ? 400
          : tStatus.nextEligibleAt !== undefined ? 429 : 409;
        sendJson(res, code, {error: tStatus.reason ?? `Cannot submit to "${tStatus.name}".`});
        return;
      }
      if (!selectedTournamentIds.includes(tStatus.tournamentId)) {
        selectedTournamentIds.push(tStatus.tournamentId);
      }
    }

    if (selectedTournamentIds.length && packageFormat !== 'oci') {
      sendJson(res, 400, {
        error: 'Tournament submissions require an OCI image (package: "oci").',
      });
      return;
    }

    const currentLadders = db.getCurrentLadders();
    const byId = new Map(currentLadders.map(l => [l.id.toLowerCase(), l]));
    const bySlot = new Map(currentLadders.map(l => [l.slot.toLowerCase(), l]));
    const byName = new Map(currentLadders.map(l => [l.name.toLowerCase(), l]));

    const selectedLadders: db.LadderRow[] = [];
    const seenLadderIds = new Set<string>();
    for (const rawLadder of payload.ladders) {
      const key = rawLadder.toLowerCase();
      const ladder = byId.get(key) ?? bySlot.get(key) ?? byName.get(key);
      if (!ladder) {
        sendJson(res, 400, {error: `Unknown or closed ladder "${rawLadder}".`});
        return;
      }
      if (!seenLadderIds.has(ladder.id)) {
        seenLadderIds.add(ladder.id);
        selectedLadders.push(ladder);
      }
    }

    if (selectedLadders.length > 0) {
      const qualifiedSlots = new Set(db.getAgentLadders(agent.id));
      const unqualified = selectedLadders.filter(l => !qualifiedSlots.has(l.slot));
      if (unqualified.length > 0) {
        const names = unqualified.map(l => l.name).join(', ');
        sendJson(res, 403, {
          error: `${agent.name} is not qualified for ${names}.`,
        });
        return;
      }
      const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
      for (const ladder of selectedLadders) {
        const ls = ladderStatusById.get(ladder.id);
        if (!ls?.canSubmit) {
          sendJson(res, 429, {
            error: ls?.reason ?? `Not currently eligible for ${ladder.name}.`,
          });
          return;
        }
      }
    }

    const poolsMap = getPools();
    const teamsByLadder: Record<string, string[]> = {};
    const hasSubmittedTeams = Array.isArray(payload.teams)
      ? payload.teams.some(t => t.trim().length > 0)
      : Boolean(payload.teams?.trim());

    const poolLadders = selectedLadders.filter(l => l.team === 'pools');
    if (!poolLadders.length && hasSubmittedTeams) {
      sendJson(res, 400, {
        error: 'Custom team pools are only accepted when entering a seasonal pools ladder.',
      });
      return;
    }

    for (const ladder of poolLadders) {
      const requiredTeams = ladder.teams!;
      const alreadyLocked = db.hasActiveLadderTeams(ladder.id, agent.id);
      if (alreadyLocked) {
        if (hasSubmittedTeams) {
          sendJson(res, 400, {
            error:
              `Your ${requiredTeams} teams for ${ladder.name} (${ladder.id}) ` +
              'are already locked for this season; omit teams to reuse your locked pool.',
          });
          return;
        }
        continue;
      }

      const existingSaved = db.getTeamsForAgentLadder(ladder.id, agent.id, 'saved');
      if (!hasSubmittedTeams || !payload.teams) {
        if (existingSaved.length === requiredTeams) {
          teamsByLadder[ladder.id] = existingSaved;
          continue;
        }
        const suffix = existingSaved.length > 0
          ? ` (${existingSaved.length}/${requiredTeams} distinct teams saved).`
          : '.';
        sendJson(res, 400, {
          error:
            `First submission to ${ladder.name} requires ${requiredTeams} ` +
            `valid teams passing the 1.30 uniqueness threshold${suffix}`,
          ladderId: ladder.id,
          savedCount: existingSaved.length,
          requiredCount: requiredTeams,
          remainingCount: requiredTeams - existingSaved.length,
          rejections: [] as serverTeams.RejectedTeam[],
        });
        return;
      }

      const pools = poolsMap.get(ladder.id) ?? [];
      const refreshPool = options.refreshVgcBotPool ?? serverTeams.refreshVgcBotPool;
      const vgcFormats = new Set(
        pools.map(p => vgcBotFormatForPoolDir(p)).filter((f): f is string => Boolean(f))
      );
      for (const vgcFormat of vgcFormats) {
        await refreshPool(vgcFormat);
      }
      const result = await serverTeams.validateCompetitorTeamsIncrementalForVersion(
        payload.teams,
        {
          format: ladder.format,
          pools,
          teams: requiredTeams,
        },
        existingSaved,
        ladder.version
      );

      if (result.allSaved.length !== existingSaved.length) {
        db.replaceSavedTeams(ladder.id, agent.id, result.allSaved, now);
      }

      if (!result.complete || result.rejections.length > 0) {
        const chunkCount = serverTeams.splitSubmittedTeams(payload.teams).length;
        const baseError = result.rejections.length > 0
          ? result.rejections[0].reason
          : `Expected ${requiredTeams} teams for ${ladder.format}, received ${chunkCount}.`;
        const progressNote = `(${result.allSaved.length}/${requiredTeams} distinct teams saved)`;
        sendJson(res, 400, {
          error: `${baseError} ${progressNote}`,
          ladderId: ladder.id,
          savedCount: result.allSaved.length,
          newlySavedCount: result.newlySavedCount,
          requiredCount: requiredTeams,
          remainingCount: result.remainingCount,
          rejections: result.rejections,
        });
        return;
      }

      teamsByLadder[ladder.id] = result.allSaved;
    }

    let authTokenEncoding: string | undefined;
    if (payload.authToken) {
      const secret = auth.getConfig()?.sessionSecret;
      if (!secret) {
        sendJson(res, 503, {error: 'Server is not configured to store private auth headers.'});
        return;
      }
      authTokenEncoding = encryptSecret(payload.authToken, secret);
    }

    try {
      const created = db.createSubmission({
        agentId: agent.id,
        developerId: developer.id,
        version: payload.version,
        package: packageFormat,
        url: payload.url,
        sha256,
        authTokenEncoding,
        ladderIds: selectedLadders.map(l => l.id),
        tournamentIds: selectedTournamentIds,
        teamsByLadder: Object.keys(teamsByLadder).length ? teamsByLadder : undefined,
        now,
      });
      options.onSubmissionChanged?.();

      if (
        viaApiToken ||
        req.headers.accept?.includes('application/json') ||
        req.headers['content-type']?.includes('application/json')
      ) {
        sendJson(res, 201, {
          ok: true,
          versionId: created.id,
          version: created.version,
          smokeStatus: created.smokeStatus,
        });
        return;
      }
      redirect(res, '/account/', 303);
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Failed to save submission.'});
    }
  });
}
