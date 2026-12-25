import * as fs from 'fs';

import {ALL_SLOTS, RETIRE_OVERRIDE_LOS_WARNING, isEntryRanked} from '../../db';
import type * as db from '../../db';
import {header, injectLiveBanner, renderer} from '../../static/build';
import {renderLiveDiagnosticMeta} from '../../static/ui/diagnostic';
import * as util from '../../static/util';
import * as arena from '../arena';
import * as badges from '../badges';
import {renderClientScript} from '../bundle';
import * as ui from '../ui';

import {deducePackageFormat, sanitizePrefillUrl} from './submission';

const ACCOUNT_CSS = fs.readFileSync(util.root('static', 'style', 'account.css'), 'utf8');
const STYLE = `${ui.AI_PANEL_STYLE}\n${ACCOUNT_CSS}`;

export interface RankingEta {
  matchesNeeded: number;
  estimatedAt?: number;
  rate?: number;
}

function renderActiveSection(
  entries: db.ActiveEntryView[],
  agentSlug: string,
  rankingEtas?: ReadonlyMap<string, RankingEta>
): util.Html {
  if (!entries.length) {
    return (
      <section id='active'>
        <h2><a href='#active' className='subtle'>Active</a></h2>
        <p className='muted'>No active versions on any ladder yet.</p>
      </section>
    );
  }

  const hasSeries = entries.some(e => e.teamMode === 'byot');
  const wtlHeaderTitle = hasSeries ? 'Match Wins – Ties – Losses' : ui.WTL_HEADER_TITLE;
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
              <th className='num' title={wtlHeaderTitle}>W–T–L</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(e => {
              const isChampion = e.role === 'champion';
              const w = e.ww + e.wt;
              const l = e.ll + e.tl;
              const t = e.split;
              const wtlTip = ui.formatMatchRecordTooltip(e, {
                series: e.teamMode === 'byot',
                bestOf: e.bestOf,
              });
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
              const statusNode: util.Child = ranked ? (
                <span className='yes'>Ranked</span>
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
    ? ui.renderAiPanelHtml(
      liveDiagnostic.p1.name,
      liveDiagnostic.p2.name,
      liveDiagnostic.p1.info,
      liveDiagnostic.p2.info,
      liveDiagnostic.winHistory,
      {interactive: false}
    )
    : '';
  const initialPayload = liveDiagnostic
    ? {
      key: `${liveDiagnostic.versionId}:${liveDiagnostic.format}`,
      meta: {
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
      },
      ...(liveDiagnostic.lines?.length ? {lines: liveDiagnostic.lines} : {}),
      ...(liveDiagnostic.p1Lines?.length ? {p1Lines: liveDiagnostic.p1Lines} : {}),
      ...(liveDiagnostic.p2Lines?.length ? {p2Lines: liveDiagnostic.p2Lines} : {}),
    }
    : undefined;
  return (
    <section
      id='live-diagnostic'
      className={liveDiagnostic ? 'live-diag-box' : 'live-diag-box hide'}
      data-server-now={String(now)}
    >
      {initialPayload && (
        <script id='live-diagnostic-data' type='application/json'>
          {util.raw(util.safeJson(initialPayload))}
        </script>
      )}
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
                {targets.join(', ')}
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
                        <span>Replace on {opt.ladderName}:</span>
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
              <td>{stateCell}</td>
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

  const badgeLadders = badges.selectBestLadderStats(activeEntries);
  const activeSlots = [...new Set(badgeLadders.map(l => l.slot))];
  const ladderChoices: db.LadderSlot[] = activeSlots.length > 0 ? activeSlots : [...ALL_SLOTS];
  const defaultLadder = ladderChoices[0];

  const cardWidth = badges.computeCardWidth({
    name: agent.name,
    ladders: badgeLadders,
    logo: agent.logo ? {uri: '', width: 22, height: 22} : undefined,
  });
  const pillWidths: Record<string, number> = {};
  for (const slot of ladderChoices) {
    pillWidths[slot] = badges.computePillWidth(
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
                  <option value={slot} selected={idx === 0}>{badges.SLOT_LABELS[slot]}</option>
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
  replacementOptionsByLadder?: ReadonlyMap<string, db.LadderReplacementOptions>;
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
    replacementOptionsByLadder,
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
      <span id='discord-val'>@{developer.discordUsername}</span>{' '}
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

      {renderActiveSection(activeEntries, agent.slug, rankingEtas)}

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
        }
      )}

      {renderClientScript('client-account')}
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

