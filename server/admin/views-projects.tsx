import {ALL_SLOTS, isEntryRanked} from '../../db';
import type * as db from '../../db';
import {SLOT_LABELS} from '../../db/ladders';
import {
  buildChipTitle,
  buildDetailVersionTitle,
  buildEligibilityReasonTitle,
  buildRefundButtonTitle,
  formatAdminReason,
  formatAge,
  serializeRefundTargets,
} from '../../static/ui/admin-format';
import * as util from '../../static/util';
import * as account from '../account';
import {formatTournamentName} from '../tournaments';
import type * as wiki from '../wiki';

import {RegistrationIssuesSnapshot} from './monitor';
import {
  AdminAgentItem,
  AdminPendingItem,
  AdminPoolProgress,
  AdminRunningSmoke,
} from './snapshot';
import {
  formatEntryFaultTooltip,
  formatFaultCounts,
  totalProtocolErrors,
} from './views-system';

function formatPoolProgress(p: AdminPoolProgress): string {
  if (p.active >= p.required) return `${p.ladderName}: ${p.active}/${p.required} teams`;
  if (p.pending > 0) return `${p.ladderName}: ${p.pending}/${p.required} teams (pending)`;
  return `${p.ladderName}: ${p.saved}/${p.required} teams (saved)`;
}

export function renderProjectDetailPanel(
  item: AdminAgentItem,
  ladderNameById: ReadonlyMap<string, string>,
  wipeableVersionIds: ReadonlySet<number>
): util.Child {
  const {agent, entries, versions, pools, tournaments, ladderStatuses} = item;
  const statusByLadder = new Map(ladderStatuses.map(ls => [ls.ladderId, ls]));
  const cooldownByVersion = new Map<string, number>();
  for (const ls of ladderStatuses) {
    if (ls.nextEligibleAt !== undefined && ls.cooldownVersion) {
      if (!cooldownByVersion.has(ls.cooldownVersion)) {
        cooldownByVersion.set(ls.cooldownVersion, ls.nextEligibleAt);
      }
    }
  }
  const activeMeta: util.Child[] = [];
  if (pools.length > 0) {
    activeMeta.push(
      <span className='pool-meta'>
        <span className='muted'>Pools:</span>
        {pools.map((p, idx) => (
          <>
            {idx > 0 && <span className='muted'>{'\u00b7'}</span>}
            <span className='pool-item'>
              <span>{formatPoolProgress(p)}</span>
              {p.wipeable && (
                <span className='action-group'>
                  <button
                    type='button'
                    className='btn-sm btn-danger'
                    data-action='wipe-pool'
                    data-agent={agent.slug}
                    data-ladder={p.ladderId}
                    data-agent-name={agent.name}
                    data-ladder-name={p.ladderName}
                    title={`Wipe saved ${p.ladderName} teams for ${agent.name}`}
                  >
                    Wipe
                  </button>
                </span>
              )}
            </span>
          </>
        ))}
      </span>
    );
  }

  return (
    <div className='detail-panel'>
      {activeMeta.length > 0 && <div className='detail-meta'>{activeMeta}</div>}

      {entries.length > 0 && (
        <div>
          <h3>Ladders</h3>
          <div className='table-wrap'>
            <table className='sub-table'>
              <thead>
                <tr>
                  <th>Ladder</th>
                  <th>Version</th>
                  <th className='num'>Rating</th>
                  <th className='num'>Matches</th>
                  <th className='num'>Telemetry</th>
                  <th className='num'>Faults</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {entries.map(e => {
                  const ranked = isEntryRanked(e);
                  const ci = Math.round(1.96 * e.se);
                  const gameFaults = e.crashes + e.timeouts + e.ooms + e.invalidChoices;
                  const protoErrs = totalProtocolErrors(e);
                  const faultTip = formatEntryFaultTooltip(e) ?? 'No recorded faults';
                  const hasCpu = e.cpuMatches > 0 && e.meanCpuCores > 0;
                  const hasGpu = e.gpuMatches > 0 && Math.round(e.meanGpuPercent) > 0;
                  const versionTitleAttrs = buildDetailVersionTitle(
                    e.version,
                    statusByLadder.get(e.ladderId)
                  );
                  return (
                    <tr>
                      <td>{e.ladderName}</td>
                      <td>
                        <code {...versionTitleAttrs}>{e.version}</code>
                        {util.renderInfoDot(e.smokeInfoStatus)}
                        {e.role === 'quarantined' && (
                          <> <span className='no'>(quarantined)</span></>
                        )}
                        {e.isAnchor && <> <span className='muted'>(anchor)</span></>}
                        {e.matchmakingWeight !== undefined && (
                          <>
                            {' '}
                            <span
                              className={e.matchmakingWeight === 0
                                ? 'status-tag'
                                : 'status-tag weighted'}
                              title={e.matchmakingWeight === 0
                                ? 'Paused on this ladder (0%)'
                                : `${e.matchmakingWeight}% reserved featured-match share`}
                            >
                              {e.matchmakingWeight}%
                            </span>
                          </>
                        )}
                      </td>
                      <td className='num'>
                        {Math.round(e.elo)}{' '}
                        <span className='muted'>±{ci}</span>
                      </td>
                      <td className='num'>
                        {e.matches}{' '}
                        <span className={ranked ? 'muted' : 'warn'}>
                          ({ranked ? 'ranked' : `SE ${Math.ceil(e.se)}`})
                        </span>
                      </td>
                      <td className='num'>
                        <span className='admin-telemetry'>
                          <span className='telemetry-group'>{Math.round(e.meanTurnMillis)}ms</span>
                          <span className='telemetry-group'>
                            {Math.round(e.peakRam).toLocaleString('en-US')} MiB
                            {hasCpu && <> · {e.meanCpuCores.toFixed(1)} CPU</>}
                            {hasGpu && <> · {Math.round(e.meanGpuPercent)}% GPU</>}
                          </span>
                        </span>
                      </td>
                      <td className='num' title={faultTip}>
                        {gameFaults > 0 ? (
                          <span className='no'>{gameFaults}</span>
                        ) : protoErrs > 0 ? (
                          <span className='warn'>0</span>
                        ) : (
                          <span className='muted'>0</span>
                        )}
                      </td>
                      <td>
                        <span className='action-group'>
                          {e.role === 'quarantined' ? (
                            <button
                              type='button'
                              className='btn-sm'
                              data-action='unquarantine'
                              data-agent={agent.slug}
                              data-agent-name={agent.name}
                              data-version={e.version}
                            >
                              Unquarantine
                            </button>
                          ) : (
                            <>
                              <button
                                type='button'
                                className='btn-sm btn-danger'
                                data-action='retire'
                                data-ladder={e.ladderId}
                                data-agent={agent.slug}
                                data-version={e.version}
                                data-agent-name={agent.name}
                                data-ladder-name={e.ladderName}
                                disabled={e.isAnchor}
                                title={
                                  e.isAnchor
                                    ? 'Assign a new 1500 Elo anchor before retiring'
                                    : `Retire ${e.version} on ${e.ladderName}`
                                }
                              >
                                Retire
                              </button>
                              <button
                                type='button'
                                className='btn-sm btn-danger'
                                data-action='quarantine'
                                data-agent={agent.slug}
                                data-agent-name={agent.name}
                                data-version={e.version}
                              >
                                Quarantine
                              </button>
                            </>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tournaments.length > 0 && (
        <div>
          <h3>Tournaments</h3>
          <div className='table-wrap'>
            <table className='sub-table'>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Name</th>
                  <th>Version</th>
                  <th className='num'>Rating</th>
                  <th className='num'>W–T–L</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {tournaments.map(t => {
                  const games = t.gameWins + t.gameTies + t.gameLosses;
                  const record = `${t.gameWins}–${t.gameTies}–${t.gameLosses}`;
                  const statusClass = t.tournamentStatus === 'running' ? 'yes' : 'muted';
                  return (
                    <tr>
                      <td className='muted'>
                        <util.Time
                          epoch={t.startsAt}
                          format='date'
                          title={[{prefix: 'Starts ', epoch: t.startsAt}]}
                        />
                      </td>
                      <td>
                        <a
                          href={`/arena/tournaments/${encodeURIComponent(t.tournamentId)}/`}
                          className='subtle'
                        >
                          {formatTournamentName(t.tournamentName)}
                        </a>
                      </td>
                      <td>
                        <code>{t.version}</code>
                        {util.renderInfoDot(t.smokeInfoStatus)}
                      </td>
                      <td className='num'>
                        {games > 0 ? (
                          <>
                            {Math.round(t.elo)}{' '}
                            <span className='muted'>±{Math.round(1.96 * t.se)}</span>
                          </>
                        ) : (
                          <span className='muted'>—</span>
                        )}
                      </td>
                      <td className='num'>
                        {games > 0 ? record : <span className='muted'>—</span>}
                      </td>
                      <td>
                        {t.finalRank !== undefined ? (
                          <>
                            #{t.finalRank}{' '}
                            <span className='muted'>({t.tournamentStatus})</span>
                          </>
                        ) : (
                          <span className={statusClass}>{t.tournamentStatus}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div>
        <h3>
          History ({versions.length > 15 ? `latest 15 of ${versions.length}` : versions.length})
        </h3>
        {versions.length === 0 ? (
          <p className='muted'>No versions submitted yet.</p>
        ) : (
          <div className='table-wrap'>
            <table className='sub-table'>
              <thead>
                <tr>
                  <th>Version</th>
                  <th>Targets</th>
                  <th>Smoke</th>
                  <th>State</th>
                  <th className='num'>Submitted</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {versions.slice(0, 15).map(v => {
                  const targets = [
                    ...v.ladders.map(id => ladderNameById.get(id) ?? id),
                    ...(v.tournamentNames ?? []).map(formatTournamentName),
                  ];
                  const statsText = account.formatSmokeStatsText(v);
                  const diagLinks = account.renderDiagnosticLinks(
                    v.diagnostics,
                    ladderNameById,
                    '/api/admin/diagnostics'
                  );
                  const playableDiags = (v.diagnostics ?? []).filter(d => d.hasLog);
                  const isTournamentOnly =
                    v.ladders.length === 0 && (v.tournamentNames?.length ?? 0) > 0;
                  const isRetired =
                    v.smokeStatus === 'passed' &&
                    !isTournamentOnly &&
                    v.activeLadderNames.length === 0;

                  let smokeEl: util.Child;
                  if (v.smokeStatus === 'pending') {
                    smokeEl = <span className='warn'>PENDING</span>;
                  } else if (v.smokeStatus === 'staged') {
                    smokeEl = (
                      <>
                        <span className='yes'>PASS</span>{' '}
                        <span className='warn'>(staged)</span>{' '}
                        <span className={v.notified ? 'muted' : 'warn'}>
                          ({v.notified ? 'DM sent' : 'DM unsent'})
                        </span>
                        {statsText && <> <span className='muted'>({statsText})</span></>}
                        {diagLinks}
                      </>
                    );
                  } else if (v.smokeStatus === 'passed' || v.smokeStatus === 'discarded') {
                    smokeEl = (
                      <>
                        {isRetired || v.smokeStatus === 'discarded'
                          ? <span>PASS</span>
                          : <span className='yes'>PASS</span>}
                        {statsText && <> <span className='muted'>({statsText})</span></>}
                        {diagLinks}
                      </>
                    );
                  } else {
                    const showInlineError = Boolean(v.smokeError) && (
                      v.smokeStatus === 'quarantined' || !v.diagnostics?.length
                    );
                    smokeEl = (
                      <>
                        <span className='no'>
                          {v.smokeStatus === 'quarantined' ? 'QUARANTINED' : 'FAIL'}
                        </span>{' '}
                        <span className={v.notified ? 'muted' : 'warn'}>
                          ({v.notified ? 'DM sent' : 'DM unsent'})
                        </span>
                        {showInlineError && (
                          <div className='smoke-error muted'>{v.smokeError}</div>
                        )}
                        {diagLinks}
                      </>
                    );
                  }

                  let stateEl: util.Child;
                  if (v.smokeStatus === 'pending') {
                    stateEl = <span className='muted'>Pending</span>;
                  } else if (v.smokeStatus === 'staged') {
                    stateEl = (
                      <span
                        className='warn'
                        title='Passed diagnostic smoke test; awaiting owner activation or discard'
                      >
                        Staged
                      </span>
                    );
                  } else if (v.smokeStatus === 'discarded') {
                    stateEl = <span className='muted'>Discarded</span>;
                  } else if (v.smokeStatus === 'failed') {
                    stateEl = <span className='muted'>Rejected</span>;
                  } else if (v.smokeStatus === 'quarantined') {
                    const stateParts: util.LocalizedTitlePart[] = [];
                    if (v.activatedAt !== undefined) {
                      stateParts.push({prefix: 'Activated ', epoch: v.activatedAt});
                    }
                    const nextEligibleAt = cooldownByVersion.get(v.version);
                    if (nextEligibleAt !== undefined) {
                      stateParts.push({prefix: 'Reupload eligible ', epoch: nextEligibleAt});
                    }
                    const stateAttrs = stateParts.length > 0 ? util.localizedTitle(stateParts) : {};
                    stateEl = <span className='no' {...stateAttrs}>Quarantined</span>;
                  } else {
                    const stateParts: util.LocalizedTitlePart[] = [];
                    if (v.activatedAt !== undefined) {
                      stateParts.push({prefix: 'Activated ', epoch: v.activatedAt});
                    }
                    const nextEligibleAt = cooldownByVersion.get(v.version);
                    if (nextEligibleAt !== undefined) {
                      stateParts.push({prefix: 'Reupload eligible ', epoch: nextEligibleAt});
                    }
                    const activatedAttrs = stateParts.length > 0
                      ? util.localizedTitle(stateParts)
                      : {};
                    const label = v.activeLadderNames.length > 0
                      ? `Active (${v.activeLadderNames.join(', ')})`
                      : isTournamentOnly
                        ? 'Entered'
                        : 'Retired';
                    stateEl = <span {...activatedAttrs}>{label}</span>;
                  }

                  const rowClasses: string[] = [];
                  if (playableDiags.length > 0) rowClasses.push('battle-row');
                  if (isRetired || v.smokeStatus === 'discarded') rowClasses.push('secondary');
                  return (
                    <tr
                      className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}
                      data-diag-ids={playableDiags.length > 0
                        ? playableDiags.map(d => String(d.id)).join(',')
                        : undefined}
                      data-diag-labels={playableDiags.length > 0
                        ? playableDiags
                          .map(d => account.diagnosticTargetLabel(d, ladderNameById))
                          .join('|')
                        : undefined}
                      tabIndex={playableDiags.length > 0 ? 0 : undefined}
                      aria-expanded={playableDiags.length > 0 ? 'false' : undefined}
                    >
                      <td>
                        {playableDiags.length > 0 && (
                          <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
                        )}
                        <code>{v.version}</code>
                        {util.renderInfoDot(v.smokeInfoStatus)}
                      </td>
                      <td className='wrap'><tt>{targets.join(', ') || '—'}</tt></td>
                      <td className='wrap'>{smokeEl}</td>
                      <td>{stateEl}</td>
                      <td className='num muted'>
                        <util.Time
                          epoch={v.submittedAt}
                          format='date'
                          title={[{prefix: 'Submitted ', epoch: v.submittedAt}]}
                        />
                      </td>
                      <td>
                        <span className='action-group'>
                          {v.smokeStatus === 'staged' && (
                            <button
                              type='button'
                              className='btn-sm btn-danger'
                              data-action='discard'
                              data-version-id={String(v.id)}
                              data-agent={agent.slug}
                              data-agent-name={agent.name}
                              data-version={v.version}
                              title={`Discard staged version ${v.version}`}
                            >
                              Discard
                            </button>
                          )}
                          {v.smokeStatus === 'passed' && (
                            <button
                              type='button'
                              className='btn-sm btn-danger'
                              data-action='quarantine'
                              data-agent={agent.slug}
                              data-agent-name={agent.name}
                              data-version={v.version}
                            >
                              Quarantine
                            </button>
                          )}
                          {v.smokeStatus === 'quarantined' && v.activatedAt !== undefined && (
                            <button
                              type='button'
                              className='btn-sm'
                              data-action='unquarantine'
                              data-agent={agent.slug}
                              data-agent-name={agent.name}
                              data-version={v.version}
                            >
                              Unquarantine
                            </button>
                          )}
                          {wipeableVersionIds.has(v.id) && (
                            <button
                              type='button'
                              className='btn-sm btn-danger'
                              data-action='wipe'
                              data-version-id={String(v.id)}
                              data-agent={agent.slug}
                              data-agent-name={agent.name}
                              data-version={v.version}
                              title={
                                `Wipe unplayed version ${v.version} from DB and runner archives`
                              }
                            >
                              Wipe
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export function renderWikiEditRows(edits: wiki.RecentEdit[]): util.Html {
  return (
    <>
      {edits.map(edit => {
        const ghUrl = `https://github.com/${encodeURIComponent(edit.author)}`;
        const isProject = edit.slug.startsWith('projects/');
        return (
          <tr>
            <td className='muted'>
              <util.Time epoch={edit.timestamp} format='date' />
            </td>
            <td>
              <a href={edit.deleted ? edit.historyHref : edit.pageHref} className='subtle'>
                {isProject && <span className='muted'>projects/</span>}
                {edit.title}
              </a>
              {edit.deleted && <span className='muted'> (deleted)</span>}
            </td>
            <td>
              {edit.deleted
                ? <code>{edit.shortSha}</code>
                : <code><a href={edit.revisionHref}>{edit.shortSha}</a></code>}{' '}
              (<a href={edit.diffHref}>diff</a>)
            </td>
            <td>
              <a href={ghUrl} className='subtle'>{edit.displayAuthor}</a>
            </td>
            <td className='wrap'>{edit.subject}</td>
          </tr>
        );
      })}
    </>
  );
}

export function renderWikiEditsSection(edits: wiki.RecentEdit[], total: number): util.Child {
  return (
    <section id='wiki'>
      <h2><a href='#wiki' className='subtle'>Wiki</a></h2>
      {total === 0 ? (
        <p className='muted'>No wiki edits yet.</p>
      ) : (
        <util.PaginatedTable
          tbodyId='wiki-tbody'
          head={(
            <tr>
              <th>Date</th>
              <th>Page</th>
              <th>Revision</th>
              <th>Author</th>
              <th>Summary</th>
            </tr>
          )}
          pager={{
            id: 'wiki-pager',
            label: 'Wiki edits pagination',
            total,
            singular: 'edit',
            plural: 'edits',
            prevLabel: '\u2190 Newer',
            nextLabel: 'Older \u2192',
            server: true,
          }}
        >
          {renderWikiEditRows(edits)}
        </util.PaginatedTable>
      )}
    </section>
  );
}

export function renderProjectRows(
  agents: AdminAgentItem[],
  ladderNameById: ReadonlyMap<string, string>,
  wipeableVersionIds: ReadonlySet<number>
): util.Html {
  return (
    <>
      {agents.map(item => {
        const {agent, developers, qualifiedLadders, submissionStatus, ladderStatuses} = item;
        const qualifiedSet = new Set(qualifiedLadders);
        const statusByLadder = new Map(ladderStatuses.map(ls => [ls.ladderId, ls]));
        const isDisabled = agent.status === 'disabled';
        const statusClass = submissionStatus.label === 'Eligible'
          ? 'yes'
          : submissionStatus.label === 'Ineligible' ? 'no' : 'muted';
        const hasCooldown = submissionStatus.nextEligibleAt !== undefined;
        const activeEntries = item.entries.filter(e => e.role !== 'quarantined');
        const quarantinedEntries = item.entries.filter(e => e.role === 'quarantined');
        const stagedVersions = item.versions.filter(v => v.smokeStatus === 'staged');
        const linkedDiscord = developers.filter(
          d => Boolean(d.discordId && d.discordUsername)
        );
        const linkedDiscordIds = new Set(linkedDiscord.map(d => d.discordId!));
        const inferredDiscord = item.discordRoleMembers.filter(
          m => !linkedDiscordIds.has(m.discordId)
        );
        const badSmogon = developers.find(
          d => d.smogonStanding === 'bad' || d.smogonStanding === 'missing'
        );
        const conciseReason = formatAdminReason(submissionStatus.reason);

        return (
          <>
            <tr
              className={isDisabled ? 'project-row secondary' : 'project-row'}
              data-agent-row={agent.slug}
              data-agent-name={agent.name}
              tabIndex={0}
              aria-expanded='false'
            >
              <td>
                <span className='row-toggle' aria-hidden='true'>{'\u25b8'}</span>
                <a
                  href={`/projects/${encodeURIComponent(agent.slug)}/`}
                  className='subtle'
                >
                  <strong>{agent.name}</strong>
                </a>
                {isDisabled && <> <span className='muted'>(disabled)</span></>}
                {badSmogon && (
                  <>
                    {' '}
                    <span
                      className='no'
                      title={
                        `${badSmogon.githubLogin} / ${badSmogon.smogonUsername}: ` +
                        `Smogon ${badSmogon.smogonStanding}`
                      }
                    >
                      (Smogon {badSmogon.smogonStanding})
                    </span>
                  </>
                )}
              </td>
              <td className='wrap'>
                {linkedDiscord.length === 0 && inferredDiscord.length === 0 ? (
                  <span
                    className='muted'
                    title={
                      developers.length > 0
                        ? 'No Discord linked ' +
                          `(${developers.map(d => d.githubLogin).join(', ')})`
                        : 'Unowned'
                    }
                  >
                    —
                  </span>
                ) : (
                  <div className='discord-list'>
                    {linkedDiscord.map(dev => (
                      <a
                        href={`https://discord.com/users/${encodeURIComponent(dev.discordId!)}`}
                        target='_blank'
                        rel='noopener noreferrer'
                        title={
                          `DM @${dev.discordUsername} on Discord · ` +
                          `GitHub: ${dev.githubLogin} · ` +
                          `Smogon: ${dev.smogonUsername} (${dev.smogonStanding})`
                        }
                      >
                        @{dev.discordUsername}
                      </a>
                    ))}
                    {inferredDiscord.map(member => (
                      <a
                        href={`https://discord.com/users/${encodeURIComponent(member.discordId)}`}
                        target='_blank'
                        rel='noopener noreferrer'
                        className='subtle discord-inferred'
                        title={
                          `DM @${member.discordUsername} on Discord · ` +
                          'Matched via 🤖 project role (not manually linked; no system DMs)'
                        }
                      >
                        @{member.discordUsername}
                      </a>
                    ))}
                  </div>
                )}
              </td>
              <td>
                <div className='ladder-checks'>
                  {ALL_SLOTS.map(slot => (
                    <label className={isDisabled ? 'disabled' : undefined}>
                      <input
                        type='checkbox'
                        className='ladder-toggle'
                        data-agent={agent.slug}
                        data-slot={slot}
                        checked={qualifiedSet.has(slot)}
                        disabled={isDisabled}
                      />
                      {SLOT_LABELS[slot]}
                    </label>
                  ))}
                </div>
              </td>
              <td className='wrap'>
                <div className='status-cell'>
                  <div className='status-head'>
                    <span className={`status-label ${statusClass}`}>
                      {submissionStatus.label}
                    </span>
                    {(hasCooldown || !isDisabled) && (
                      <span className='status-actions'>
                        {hasCooldown && (
                          <button
                            type='button'
                            className='btn-sm'
                            data-action='refund'
                            data-agent={agent.slug}
                            data-agent-name={agent.name}
                            data-refund-targets={serializeRefundTargets(
                              submissionStatus,
                              ladderStatuses
                            )}
                            {...buildRefundButtonTitle(submissionStatus, ladderStatuses)}
                          >
                            Refund
                          </button>
                        )}
                        {!isDisabled && (
                          <button
                            type='button'
                            className={agent.unlimitedSmokeTests ? 'btn-sm btn-warn' : 'btn-sm'}
                            data-action='smoke-limit'
                            data-agent={agent.slug}
                            data-agent-name={agent.name}
                            data-unlimited={agent.unlimitedSmokeTests ? 'true' : 'false'}
                            title={
                              agent.unlimitedSmokeTests
                                ? 'Re-enable the 3-per-24h failed/discarded diagnostic rate limit'
                                : 'Disable the 3-per-24h failed/discarded diagnostic rate limit'
                            }
                          >
                            {agent.unlimitedSmokeTests ? 'Unlimited' : 'Limited'}
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  <span
                    className={
                      conciseReason
                        ? 'muted status-reason'
                        : 'muted status-reason hide'
                    }
                    {...buildEligibilityReasonTitle(submissionStatus, ladderStatuses)}
                  >
                    {util.renderLocalizedText(conciseReason)}
                  </span>
                  {item.pools.map(p => (
                    <span className='muted status-note'>
                      {formatPoolProgress(p)}
                    </span>
                  ))}
                </div>
              </td>
              <td className='wrap'>
                {activeEntries.length === 0 &&
                  quarantinedEntries.length === 0 &&
                  stagedVersions.length === 0 &&
                  item.tournaments.length === 0 ? (
                    <span className='muted'>—</span>
                  ) : (
                    <div className='chip-list'>
                      {activeEntries.map(e => {
                        const faults = formatFaultCounts(
                          e.crashes,
                          e.timeouts,
                          e.ooms,
                          e.invalidChoices
                        );
                        const tip = faults.length > 0
                          ? `${e.ladderName} ${e.version} ` +
                            `(${e.matches} matches · ${faults.join(', ')})`
                          : `${e.ladderName} ${e.version} (${e.matches} matches)`;
                        const chipTitleAttrs = buildChipTitle(
                          tip,
                          e.version,
                          statusByLadder.get(e.ladderId)
                        );
                        return (
                          <span
                            className={faults.length > 0 ? 'chip chip-warn' : 'chip'}
                            data-chip-ladder={e.ladderId}
                            data-chip-version={e.version}
                            data-chip-tip={tip}
                            {...chipTitleAttrs}
                          >
                            {e.ladderName} {e.version}
                            {util.renderInfoDot(e.smokeInfoStatus)}
                          </span>
                        );
                      })}
                      {quarantinedEntries.map(e => {
                        const tip = `Quarantined on ${e.ladderName}`;
                        const chipTitleAttrs = buildChipTitle(
                          tip,
                          e.version,
                          statusByLadder.get(e.ladderId)
                        );
                        return (
                          <span
                            className='chip chip-bad'
                            data-chip-ladder={e.ladderId}
                            data-chip-version={e.version}
                            data-chip-tip={tip}
                            {...chipTitleAttrs}
                          >
                            {e.ladderName} {e.version} [Q]
                            {util.renderInfoDot(e.smokeInfoStatus)}
                          </span>
                        );
                      })}
                      {stagedVersions.map(v => (
                        <span
                          className='chip chip-warn'
                          title={
                            `Staged version ${v.version} awaiting owner activation ` +
                            'or discard'
                          }
                        >
                          {v.version}
                          {util.renderInfoDot(v.smokeInfoStatus)}
                        </span>
                      ))}
                      {item.tournaments.map(t => {
                        const tName = formatTournamentName(t.tournamentName);
                        return (
                          <span
                            className='chip'
                            {...util.localizedTitle([
                              `${tName} (${t.version})`,
                              {epoch: t.startsAt},
                            ])}
                          >
                            {tName}
                            {util.renderInfoDot(t.smokeInfoStatus)}
                          </span>
                        );
                      })}
                    </div>
                  )}
              </td>
            </tr>
            <tr className='detail-row hide' data-detail-for={agent.slug}>
              <td colSpan={5}>
                {renderProjectDetailPanel(item, ladderNameById, wipeableVersionIds)}
              </td>
            </tr>
          </>
        );
      })}
    </>
  );
}

export interface AuthorProject {
  slug: string;
  name: string;
}

export function buildAuthorProjectsFromAgents(
  agents: readonly AdminAgentItem[]
): Map<string, AuthorProject> {
  const out = new Map<string, AuthorProject>();
  for (const item of agents) {
    for (const dev of item.developers) {
      out.set(dev.githubLogin.toLowerCase(), {slug: item.agent.slug, name: item.agent.name});
    }
  }
  return out;
}

export function buildAuthorProjectsFromDb(database: db.Database): Map<string, AuthorProject> {
  const out = new Map<string, AuthorProject>();
  const devsByAgent = database.getDevelopersByAgent();
  for (const agent of database.getAllAgents()) {
    for (const dev of devsByAgent.get(agent.id) ?? []) {
      out.set(dev.githubLogin.toLowerCase(), {slug: agent.slug, name: agent.name});
    }
  }
  return out;
}

const ARENA_REGISTRATION_PREFIX = /^\s*\[Arena\]\s*/i;

function formatRegistrationTitle(title: string): string {
  const stripped = title.replace(ARENA_REGISTRATION_PREFIX, '').trim();
  return stripped || title;
}

export function renderRegistrationsInner(
  registrations: RegistrationIssuesSnapshot,
  now: number,
  authorProjects: ReadonlyMap<string, AuthorProject>
): util.Html {
  const {issues, checkedAt, error} = registrations;
  const count = issues.length;
  const checkedAttrs = checkedAt !== undefined
    ? util.localizedTitle([{prefix: 'Checked ', epoch: checkedAt}])
    : {};
  return (
    <>
      <div className='section-head'>
        <h2>
          <a href='#registrations' className='subtle'>Registrations ({count})</a>
        </h2>
        {checkedAt !== undefined && (
          <span className='section-meta muted' {...checkedAttrs}>
            Checked <span id='admin-reg-age'>{formatAge(now - checkedAt)} ago</span>
          </span>
        )}
      </div>
      {error && (
        <p className='warn reg-error'>
          {count > 0
            ? `Last poll failed: ${error} (showing last known issues).`
            : `Unable to poll GitHub registration issues: ${error}.`}
        </p>
      )}
      {count === 0 ? (
        !error && <p className='muted'>No open registration issues.</p>
      ) : (
        <util.PaginatedTable
          head={
            <tr>
              <th>Opened</th>
              <th>Issue</th>
              <th>Author</th>
              <th className='num'>Comments</th>
              <th className='num'>Updated</th>
            </tr>
          }
          pager={{
            id: 'registrations-pager',
            label: 'Registration issues pagination',
            total: issues.length,
            singular: 'issue',
            plural: 'issues',
          }}
        >
          {issues.map((issue, idx) => {
            const existing = authorProjects.get(issue.author.toLowerCase());
            return (
              <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
                <td className='muted'>
                  <util.Time
                    epoch={issue.createdAt}
                    format='date'
                    title={[{prefix: 'Opened ', epoch: issue.createdAt}]}
                  />
                </td>
                <td className='wrap'>
                  <a
                    href={issue.url}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='subtle'
                  >
                    #{issue.number}{' '}
                    <strong>{formatRegistrationTitle(issue.title)}</strong>
                  </a>
                </td>
                <td>
                  <a
                    href={issue.authorUrl}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='subtle'
                  >
                    {issue.author}
                  </a>
                  {existing && (
                    <>
                      {' '}
                      <span className='muted'>
                        (
                        <a
                          href={`/projects/${encodeURIComponent(existing.slug)}/`}
                          className='subtle'
                        >
                          {existing.name}
                        </a>
                        )
                      </span>
                    </>
                  )}
                </td>
                <td className='num'>
                  {issue.comments > 0 ? issue.comments : <span className='muted'>0</span>}
                </td>
                <td className='num muted'>
                  <util.Time
                    epoch={issue.updatedAt}
                    format='date'
                    title={[{prefix: 'Updated ', epoch: issue.updatedAt}]}
                  />
                </td>
              </tr>
            );
          })}
        </util.PaginatedTable>
      )}
    </>
  );
}

export function renderRegistrationsSection(
  registrations: RegistrationIssuesSnapshot,
  now: number,
  authorProjects: ReadonlyMap<string, AuthorProject>
): util.Child {
  return (
    <section
      id='registrations'
      data-checked-at={registrations.checkedAt !== undefined ? String(registrations.checkedAt) : ''}
    >
      {renderRegistrationsInner(registrations, now, authorProjects)}
    </section>
  );
}

export function renderProjectsMeta(sub: db.SubmissionAdminSummary): util.Html {
  const tipParts: string[] = [
    `Last 24h: ${sub.submitted24h} ${sub.submitted24h === 1 ? 'submission' : 'submissions'}`,
    `${sub.smokeRuns24h} diagnostic ${sub.smokeRuns24h === 1 ? 'run' : 'runs'} ` +
      `(${sub.smokePassed24h} passed, ${sub.smokeFailed24h} failed` +
      `${sub.smokeDiscarded24h > 0 ? `, ${sub.smokeDiscarded24h} discarded` : ''}; ` +
      `${sub.diagnosticGames24h} ${sub.diagnosticGames24h === 1 ? 'game' : 'games'})`,
    `${sub.activated24h} activated`,
  ];
  if (sub.pendingCount > 0) tipParts.push(`${sub.pendingCount} pending`);
  if (sub.stagedCount > 0) tipParts.push(`${sub.stagedCount} staged`);
  tipParts.push(`${sub.totalActivated.toLocaleString('en-US')} activated all-time`);

  const tipLines = [tipParts.join(' · ')];
  if (sub.recentRuns.length > 0) {
    const items = sub.recentRuns.map(r => {
      const label = `${r.agentName} ${r.version}`;
      return r.smokeStatus === 'passed' ? label : `${label} (${r.smokeStatus})`;
    });
    tipLines.push(`Runs: ${items.join(', ')}`);
  }
  if (sub.recentActivated.length > 0) {
    const items = sub.recentActivated.map(a => `${a.agentName} ${a.version}`);
    tipLines.push(`Activated: ${items.join(', ')}`);
  }

  return (
    <span id='projects-meta' className='section-meta muted' title={tipLines.join('\n')}>
      {sub.smokeRuns24h.toLocaleString('en-US')} {sub.smokeRuns24h === 1 ? 'run' : 'runs'}
      {sub.smokeFailed24h > 0 && ` (${sub.smokeFailed24h.toLocaleString('en-US')} fail)`}
      {' · '}
      {sub.activated24h.toLocaleString('en-US')} activated
    </span>
  );
}

function formatSmokePhase(r: AdminRunningSmoke): string {
  if (r.phase === 'init') return 'Init';
  if (r.phase === 'preview') return 'Preview';
  return `Turn ${r.turn}`;
}

export function renderSmokeQueueInner(opts: {
  runningSmokeTests: AdminRunningSmoke[];
  pendingSubmissions: AdminPendingItem[];
  now: number;
  ladderNameById: ReadonlyMap<string, string>;
  tournamentNameById: ReadonlyMap<string, string>;
}): util.Html {
  const {
    runningSmokeTests,
    pendingSubmissions,
    now,
    ladderNameById,
    tournamentNameById,
  } = opts;
  const runningIds = new Set(runningSmokeTests.map(r => r.versionId));
  const queued = pendingSubmissions.filter(p => !runningIds.has(p.versionId));
  const total = runningSmokeTests.length + queued.length;

  const formatTargets = (ladders: readonly string[], tournaments: readonly string[]): string[] => [
    ...ladders.map(id => ladderNameById.get(id) ?? id),
    ...tournaments.map(id => formatTournamentName(tournamentNameById.get(id) ?? `#${id}`)),
  ];

  const rows: util.Child[] = [];
  for (const r of runningSmokeTests) {
    const idx = rows.length;
    const targets = formatTargets(r.ladders, r.tournaments);
    const activeTarget = formatTournamentName(r.targetName);
    const targetText = targets.length > 0 ? targets.join(', ') : activeTarget;
    const showActiveTarget =
      targets.length > 1 || (targets.length === 1 && targets[0] !== activeTarget);
    const tipAttrs = util.localizedTitle([
      {prefix: 'Started ', epoch: r.startedAt},
      `P1 ${Math.max(0, Math.round(r.p1.bankSeconds))}s · ` +
        `P2 ${Math.max(0, Math.round(r.p2.bankSeconds))}s`,
      ...(r.peakRam !== undefined ? [`${r.peakRam.toLocaleString('en-US')} MiB peak`] : []),
      {prefix: 'Updated ', epoch: r.updatedAt},
    ]);
    rows.push(
      <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
        <td className='wrap' {...tipAttrs}>
          <span className='yes'>Running</span>{' '}
          <span className='muted'>
            {showActiveTarget ? `${activeTarget} · ` : ''}
            {formatSmokePhase(r)} ·{' '}
            <span data-age-epoch={String(r.startedAt)}>{formatAge(now - r.startedAt)}</span>
          </span>
        </td>
        <td>
          <a href={`/projects/${encodeURIComponent(r.agentSlug)}/`} className='subtle'>
            {r.agentName}
          </a>
        </td>
        <td>
          <code>{r.version}</code>
          {r.package && <> <span className='muted'>{r.package}</span></>}
        </td>
        <td className='wrap'><tt>{targetText || '—'}</tt></td>
        <td className='num muted'>
          {r.submittedAt !== undefined ? (
            <span
              data-age-epoch={String(r.submittedAt)}
              data-age-suffix=' ago'
              {...util.localizedTitle([{prefix: 'Submitted ', epoch: r.submittedAt}])}
            >
              {formatAge(now - r.submittedAt)} ago
            </span>
          ) : '—'}
        </td>
      </tr>
    );
  }
  queued.forEach((item, pos) => {
    const idx = rows.length;
    const targets = formatTargets(item.ladders, item.tournaments);
    rows.push(
      <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
        <td>
          Queued <span className='muted'>#{pos + 1}</span>
        </td>
        <td>
          <a href={`/projects/${encodeURIComponent(item.agentSlug)}/`} className='subtle'>
            {item.agentName}
          </a>
        </td>
        <td>
          <code>{item.version}</code>{' '}
          <span className='muted'>{item.package}</span>
        </td>
        <td className='wrap'><tt>{targets.join(', ') || '—'}</tt></td>
        <td className='num muted'>
          <span
            data-age-epoch={String(item.submittedAt)}
            data-age-suffix=' ago'
            {...util.localizedTitle([{prefix: 'Submitted ', epoch: item.submittedAt}])}
          >
            {formatAge(now - item.submittedAt)} ago
          </span>
        </td>
      </tr>
    );
  });

  return (
    <>
      <h2>
        <a href='#smoke-queue' className='subtle'>Smoke Queue ({total})</a>
      </h2>
      {total === 0 ? (
        <p className='muted'>No smoke tests queued or running.</p>
      ) : (
        <util.PaginatedTable
          head={(
            <tr>
              <th>Status</th>
              <th>Project</th>
              <th>Version</th>
              <th>Targets</th>
              <th className='num'>Queued</th>
            </tr>
          )}
          pager={{
            id: 'smoke-queue-pager',
            label: 'Smoke queue pagination',
            total,
            singular: 'submission',
            plural: 'submissions',
          }}
        >
          {rows}
        </util.PaginatedTable>
      )}
    </>
  );
}

export function renderSmokeQueueSection(opts: {
  runningSmokeTests: AdminRunningSmoke[];
  pendingSubmissions: AdminPendingItem[];
  now: number;
  ladderNameById: ReadonlyMap<string, string>;
  tournamentNameById: ReadonlyMap<string, string>;
}): util.Child {
  return (
    <section id='smoke-queue'>
      {renderSmokeQueueInner(opts)}
    </section>
  );
}

