import type * as db from '../../db';
import * as util from '../../static/util';
import * as arena from '../arena';
import * as matchmaking from '../matchmaking';
import * as ratings from '../ratings';
import * as ui from '../ui';

import {AdminLadderItem, AdminLiveBattle} from './snapshot';
import {renderAdminLivePanel} from './views-system';

function formatSlotP1PValueLabel(p: number, compact = false): string {
  if (compact) {
    if (p < 0.01) return 'p<0.01';
    if (p < 0.05 && p >= 0.045) return 'p<0.05';
    return `p=${p.toFixed(2)}`;
  }
  if (p < 0.0001) return 'p<0.0001';
  if (p < 0.01) return `p=${p.toFixed(4)}`;
  if (p < 0.1) return `p=${p.toFixed(3)}`;
  return `p=${p.toFixed(2)}`;
}

function formatSlotP1ChanceOdds(p: number): string | undefined {
  if (p >= 0.5) return undefined;
  if (p <= 0 || 1 / p >= 1_000_000) return '<1 in 1,000,000';
  return `~1 in ${Math.round(1 / p).toLocaleString('en-US')}`;
}

function slotP1Class(p: number | undefined): string {
  if (p === undefined) return 'muted';
  if (p < 0.01) return 'no';
  if (p < 0.05) return 'warn';
  return 'muted';
}

function formatSlotP1Title(stats: ratings.SlotP1Stats): string {
  const games = stats.games ?? stats.matches * 2;
  const splits = stats.wl + stats.lw > 0
    ? `: ${stats.wl.toLocaleString('en-US')} WL vs. ${stats.lw.toLocaleString('en-US')} LW splits`
    : '';
  const base =
    `Showdown slot P1 win rate across ${stats.matches.toLocaleString('en-US')} matches ` +
    `(${games.toLocaleString('en-US')} games)${splits}`;
  if (stats.pValue === undefined) return base;
  const odds = formatSlotP1ChanceOdds(stats.pValue);
  const pText = formatSlotP1PValueLabel(stats.pValue);
  return `${base} · exact two-sided McNemar ${pText}${odds ? ` (${odds} by chance)` : ''}`;
}

export function renderLaddersMeta(
  matches24h: number,
  totalMatches: number,
  slotP1: ratings.SlotP1Stats | undefined
): util.Html {
  return (
    <>
      {slotP1 && (
        <>
          <span className={slotP1Class(slotP1.pValue)} title={formatSlotP1Title(slotP1)}>
            P1 {slotP1.winPercent.toFixed(1)}%
            {slotP1.pValue !== undefined ? ` (${formatSlotP1PValueLabel(slotP1.pValue)})` : ''}
          </span>
          {' · '}
        </>
      )}
      <span title='Total matches completed across current ladders in the last 24h / all-time'>
        {matches24h.toLocaleString('en-US')}/{totalMatches.toLocaleString('en-US')}
      </span>
    </>
  );
}

export function renderLadderRows(
  ladders: AdminLadderItem[],
  liveBattle: AdminLiveBattle | undefined,
  liveUpdatedAt: number | undefined,
  now: number,
  includeLivePanel = true
): util.Html {
  const weightedLadderIds = ladders
    .filter(l => l.ladder.matchmakingWeight !== undefined)
    .map(l => l.ladder.id);
  const liveBySlot = new Map<db.LadderSlot, db.LadderRow>();
  for (const item of ladders) {
    if (item.ladder.status === 'active' || item.ladder.status === 'settling') {
      liveBySlot.set(item.ladder.slot, item.ladder);
    }
  }
  return (
    <>
      {ladders.map(({
        ladder, summary, slotP1, matchmaking: mm, entrants, settled, pausedByWeight,
      }) => {
        const slotLabel = ladder.slot.toUpperCase();
        const fullLadderName = arena.formatLadderFullName(ladder);
        const statusLabel = settled ? 'settled' : ladder.status;
        const statusClass = ladder.status === 'active' || settled
          ? 'yes'
          : ladder.status === 'settling' ? 'warn' : 'muted';
        const weight = ladder.matchmakingWeight;
        const total = summary.activeEntries;
        const ranked = Math.max(0, total - summary.provisionalEntries);
        const anchorHref = summary.anchor
          ? `/projects/${encodeURIComponent(summary.anchor.agentSlug)}/` +
        `?v=${encodeURIComponent(summary.anchor.version)}` +
        `#${encodeURIComponent(arena.ladderKey(ladder).toLowerCase())}`
          : undefined;
        const isLive = liveBattle?.ladderId === ladder.id;
        const updatedAt = liveUpdatedAt ?? now;
        const liveSeats = isLive && liveBattle ? ui.liveDisplaySeats(liveBattle) : undefined;
        const liveMetaJson = liveSeats && liveBattle
          ? JSON.stringify({
            updatedAt,
            format: liveBattle.format,
            phase: liveBattle.phase,
            activeSlot: liveSeats.activeSlot,
            startedAt: liveBattle.startedAt,
            turnStartedAt: liveBattle.turnStartedAt,
            p1Bank: liveSeats.p1.bankSeconds,
            p2Bank: liveSeats.p2.bankSeconds,
          })
          : undefined;
        const anchorLabel = summary.anchor
          ? `${summary.anchor.agentName} ${summary.anchor.version}`
          : 'none';
        const weightLabel = weight !== undefined
          ? (weight === 0 ? 'paused (0%)' : `${weight}% share`)
          : undefined;
        const ladderTitle =
          `${fullLadderName} (${ladder.id}) · ${ladder.format} · ${statusLabel}` +
          `${weightLabel ? ` · ${weightLabel}` : ''} · ` +
          `@pkmn/sim ${ladder.version} · Anchor: ${anchorLabel}`;
        const unavailCount = mm?.unavailableAgents.length ?? 0;
        const entrantsTitle =
          `${ranked} ranked of ${total} active entries ` +
      `(${summary.eligibleAgents} eligible)`;
        const hasWait = mm !== undefined && mm.maxWait > 0;
        const waitRatio = hasWait ? mm.wait / mm.maxWait : 0;
        const waitCls = !hasWait
          ? ''
          : (mm.starved || waitRatio >= 0.8 ? 'no' : (waitRatio >= 0.5 ? 'warn' : ''));
        const nextPair = mm?.next;
        const slotP1Odds = slotP1?.pValue !== undefined
          ? formatSlotP1ChanceOdds(slotP1.pValue)
          : undefined;
        const ladderHref = arena.ladderHref(ladder);
        const canWeight = ladder.status === 'active' || ladder.status === 'settling';
        const weightedEntrants = (entrants ?? []).filter(e => e.matchmakingWeight !== undefined);
        const entrantWeightSum = weightedEntrants.reduce(
          (sum, e) => sum + (e.matchmakingWeight ?? 0),
          0
        );
        const pausedEntrantCount = weightedEntrants.filter(e => e.matchmakingWeight === 0).length;
        const hasEntrantWeights = weightedEntrants.length > 0;
        const rowClasses = ['ladder-row'];
        if (isLive) rowClasses.push('ladder-live-row');
        if (pausedByWeight) rowClasses.push('secondary');
        return (
          <>
            <tr
              className={rowClasses.join(' ')}
              data-ladder-id={ladder.id}
              tabIndex={0}
              aria-expanded='false'
            >
              <td title={ladderTitle}>
                <span className='row-toggle' aria-hidden='true'>{'\u25b8'}</span>
                <a
                  href={ladderHref}
                  className='subtle'
                >
                  <strong>{slotLabel}</strong>
                </a>
                {weight !== undefined && (
                  <span
                    className={weight === 0 ? 'status-tag' : 'status-tag weighted'}
                    title={weight === 0
                      ? 'Paused (0% of arena matches)'
                      : `${weight}% of arena matches`}
                  >
                    {weight}%
                  </span>
                )}
                {settled && (
                  <span className='status-tag settled'>settled</span>
                )}
                {ladder.status === 'upcoming' && (
                  <span className='status-tag'>upcoming</span>
                )}
                <span
                  className={isLive
                    ? 'live-pill ladder-live-pill'
                    : 'live-pill ladder-live-pill hide'}
                  title={isLive && liveBattle
                    ? `${liveBattle.p1.name} vs. ${liveBattle.p2.name} ` +
                  '— click row to toggle live details'
                    : undefined}
                >
                  {'\u25cf'} LIVE
                </span>
              </td>
              <td className='num' title={entrantsTitle}>
                {ranked}/{total}
                {unavailCount > 0 && (
                  <> <span className='warn'>({unavailCount} off)</span></>
                )}
              </td>
              <td
                className={`num${waitCls ? ` ${waitCls}` : ''}`}
                title={hasWait ? `Aging ${mm.aging.toFixed(2)}×` : undefined}
              >
                {hasWait
                  ? `${mm.wait}/${mm.maxWait}`
                  : <span className='muted'>—</span>}
              </td>
              <td
                title={nextPair
                  ? `Score ${matchmaking.formatMillinats(nextPair.breakdown.score)}`
                  : undefined}
              >
                {nextPair
                  ? matchmaking.renderMatchupInline(
                    nextPair.p1,
                    nextPair.p2,
                    Boolean(mm?.isNextGlobal)
                  )
                  : <span className='muted'>—</span>}
              </td>
              <td
                className='num'
                title={slotP1 ? formatSlotP1Title(slotP1) : undefined}
              >
                {slotP1 ? (
                  <>
                    {slotP1.winPercent.toFixed(1)}%
                    {' '}
                    {slotP1.pValue !== undefined ? (
                      <span className={`slot-p1-p ${slotP1Class(slotP1.pValue)}`}>
                        ({formatSlotP1PValueLabel(slotP1.pValue, true)})
                      </span>
                    ) : (
                      <span className='slot-p1-p' aria-hidden='true' />
                    )}
                  </>
                ) : (
                  <span className='muted'>—</span>
                )}
              </td>
              <td className='num'>
                {summary.matches24h.toLocaleString('en-US')}/
                {summary.totalMatches.toLocaleString('en-US')}
              </td>
            </tr>
            <tr
              className='detail-row ladder-live-detail hide'
              data-ladder-detail={ladder.id}
              data-live-meta={liveMetaJson}
            >
              <td colSpan={6}>
                <div className='ladder-live-slot'>
                  {includeLivePanel && isLive && liveBattle
                    ? renderAdminLivePanel(liveBattle, updatedAt, now)
                    : undefined}
                </div>
                <div className='ladder-meta-slot detail-kv'>
                  {fullLadderName !== slotLabel && (
                    <span>
                      <span className='muted'>Ladder:</span>{' '}
                      <strong>{fullLadderName}</strong>
                    </span>
                  )}
                  <span>
                    <span className='muted'>Status:</span>{' '}
                    <span className={statusClass}>
                      {settled ? 'settling (settled)' : ladder.status}
                    </span>
                  </span>
                  <span>
                    <span className='muted'>Sim:</span>{' '}
                    <tt title={ladder.format}>{ladder.version}</tt>
                  </span>
                  <span>
                    <span className='muted'>Anchor:</span>{' '}
                    {summary.anchor && anchorHref ? (
                      <a href={anchorHref} className='subtle'>
                        {summary.anchor.agentName}{' '}
                        <code className='muted'>{summary.anchor.version}</code>
                      </a>
                    ) : (
                      <span className='muted'>—</span>
                    )}
                  </span>
                  {mm && mm.hasResidency && (
                    <span>
                      <span className='muted'>Cache:</span>{' '}
                      {mm.hotCount} hot / {mm.coldCount} cold
                      {mm.unavailableAgents.length > 0 && (
                        <>
                          {' · '}
                          <span className='warn'>
                            {mm.unavailableAgents.map(a => a.name).join(', ')} off
                          </span>
                        </>
                      )}
                    </span>
                  )}
                  {slotP1 && (
                    <span title={formatSlotP1Title(slotP1)}>
                      <span className='muted'>Slot P1:</span>{' '}
                      {slotP1.winPercent.toFixed(1)}%{' '}
                      <span className={slotP1Class(slotP1.pValue)}>
                        {slotP1.wl + slotP1.lw > 0 ? (
                          <>
                            ({slotP1.wl.toLocaleString('en-US')} WL /{' '}
                            {slotP1.lw.toLocaleString('en-US')} LW
                            {slotP1.pValue !== undefined
                              ? ` · ${formatSlotP1PValueLabel(slotP1.pValue)}` +
                                (slotP1Odds ? `, ${slotP1Odds}` : '')
                              : ''})
                          </>
                        ) : (
                          `(${(slotP1.games ?? slotP1.matches * 2).toLocaleString('en-US')} games)`
                        )}
                      </span>
                    </span>
                  )}
                  {nextPair && (
                    <span>
                      <span className='muted'>Next:</span>{' '}
                      {matchmaking.renderPickFactors(nextPair.breakdown, {showAging: hasWait})}
                    </span>
                  )}
                  <span className='action-group'>
                    {canWeight && (
                      <>
                        <label
                          className='weight-inline'
                          title={
                            'Target % of arena matches ' +
                            '(blank = auto, 0 = pause, 100 = exclusive)'
                          }
                        >
                          <span className='muted'>Share:</span>
                          <input
                            type='number'
                            className='weight-input'
                            min='0'
                            max='100'
                            step='5'
                            placeholder='auto'
                            value={weight !== undefined ? String(weight) : ''}
                            data-ladder-weight={ladder.id}
                            data-initial-weight={weight !== undefined ? String(weight) : ''}
                            data-ladder-name={fullLadderName}
                            data-other-weighted={weightedLadderIds
                              .filter(id => id !== ladder.id)
                              .join(',')}
                            aria-label={`${fullLadderName} matchmaking share`}
                          />
                          <span className='muted'>%</span>
                        </label>
                        <button
                          type='button'
                          className='btn-sm'
                          data-ladder-weight-save={ladder.id}
                          title='Apply entered matchmaking share for this ladder'
                        >
                          Apply
                        </button>
                        {weight !== 100 && (
                          <button
                            type='button'
                            className='btn-sm'
                            data-ladder-weight-preset='100'
                            data-ladder-id={ladder.id}
                            data-ladder-name={fullLadderName}
                            data-other-weighted={weightedLadderIds
                              .filter(id => id !== ladder.id)
                              .join(',')}
                            title='Focus 100% of arena matches exclusively on this ladder'
                          >
                            100%
                          </button>
                        )}
                        {weight !== undefined && (
                          <button
                            type='button'
                            className='btn-sm btn-warn'
                            data-ladder-weight-preset='auto'
                            data-ladder-id={ladder.id}
                            title='Return this ladder to normal cross-ladder matchmaking'
                          >
                            Auto
                          </button>
                        )}
                      </>
                    )}
                    {ladder.status === 'settling' && (
                      <button
                        type='button'
                        className='btn-sm btn-danger'
                        data-ladder-status-action='archived'
                        data-ladder-id={ladder.id}
                        data-ladder-name={fullLadderName}
                        title='Freeze and archive this settling ladder'
                      >
                        Archive
                      </button>
                    )}
                    {ladder.status === 'upcoming' && (() => {
                      const blockingLive = liveBySlot.get(ladder.slot);
                      const blocked = blockingLive !== undefined && blockingLive.id !== ladder.id;
                      const blockedTitle = blocked
                        ? `Archive ${arena.formatLadderFullName(blockingLive)} before activating`
                        : 'Activate this upcoming ladder for matchmaking';
                      return (
                        <button
                          type='button'
                          className='btn-sm'
                          data-ladder-status-action='active'
                          data-ladder-id={ladder.id}
                          data-ladder-name={fullLadderName}
                          disabled={blocked}
                          title={blockedTitle}
                        >
                          Activate
                        </button>
                      );
                    })()}
                  </span>
                </div>
                {canWeight && entrants && (entrants.length >= 2 || hasEntrantWeights) && (
                  <div className='ladder-weights-slot' data-agent-weights-ladder={ladder.id}>
                    <details className='ladder-weights-disclosure' open={hasEntrantWeights}>
                      <summary>
                        <span className='row-toggle' aria-hidden='true'>{'\u25b8'}</span>
                        <span>Entrant shares</span>
                        <span className='muted'>
                          {hasEntrantWeights
                            ? (
                              ` · ${entrantWeightSum}% reserved / ` +
                              `${100 - entrantWeightSum}% auto` +
                              (pausedEntrantCount > 0 ? ` · ${pausedEntrantCount} paused` : '')
                            )
                            : ' · auto'}
                        </span>
                      </summary>
                      <div className='table-wrap'>
                        <table className='sub-table'>
                          <thead>
                            <tr>
                              <th>Version</th>
                              <th className='num'>Elo</th>
                              <th className='num'>Matches</th>
                              <th
                                className='num'
                                title={
                                  'Share on this ladder ' +
                                  '(0 = pause, 1–100 = reserved %, blank = auto)'
                                }
                              >
                                Share
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {entrants.map(e => (
                              <tr
                                className={e.matchmakingWeight === 0 || e.unavailable
                                  ? 'secondary'
                                  : undefined}
                              >
                                <td>
                                  {e.href ? (
                                    <a href={e.href} className='subtle'>
                                      {e.matchmakingWeight !== undefined && e.matchmakingWeight > 0
                                        ? <strong>{e.name}</strong>
                                        : e.name}
                                    </a>
                                  ) : (
                                    e.matchmakingWeight !== undefined && e.matchmakingWeight > 0
                                      ? <strong>{e.name}</strong>
                                      : e.name
                                  )}{' '}
                                  <code className='muted'>{e.version}</code>
                                  {e.unavailable && (
                                    <>
                                      {' '}
                                      <span
                                        className='muted'
                                        title='Temporarily unavailable on runner'
                                      >
                                        (off)
                                      </span>
                                    </>
                                  )}
                                </td>
                                <td className='num'>
                                  {Math.round(e.elo)}{' '}
                                  <span className='muted'>±{Math.round(1.96 * e.se)}</span>
                                </td>
                                <td className='num'>{e.matches}</td>
                                <td className='num'>
                                  <input
                                    type='number'
                                    className='weight-input'
                                    min='0'
                                    max='100'
                                    step='5'
                                    placeholder='auto'
                                    value={e.matchmakingWeight !== undefined
                                      ? String(e.matchmakingWeight)
                                      : ''}
                                    data-agent-weight-input={String(e.versionId)}
                                    data-initial-weight={e.matchmakingWeight !== undefined
                                      ? String(e.matchmakingWeight)
                                      : ''}
                                    aria-label={`${e.name} ${e.version} share on ${fullLadderName}`}
                                  />
                                  <span className='muted'>%</span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className='ladder-weights-actions'>
                        <button
                          type='button'
                          className='btn-sm'
                          data-agent-weights-save={ladder.id}
                        >
                          Apply
                        </button>
                        {hasEntrantWeights && (
                          <button
                            type='button'
                            className='btn-sm btn-warn'
                            data-agent-weights-clear={ladder.id}
                          >
                            Clear
                          </button>
                        )}
                        <span className='weight-error no hide' role='alert' />
                      </div>
                    </details>
                  </div>
                )}
              </td>
            </tr>
          </>
        );
      })}
    </>
  );
}

export function renderLaddersSection(opts: {
  ladders: AdminLadderItem[];
  matches24h: number;
  totalMatches: number;
  slotP1?: ratings.SlotP1Stats;
  liveBattle?: AdminLiveBattle;
  liveUpdatedAt?: number;
  now: number;
}): util.Child {
  const {ladders, matches24h, totalMatches, slotP1, liveBattle, liveUpdatedAt, now} = opts;
  return (
    <section id='ladders'>
      <div className='section-head'>
        <h2><a href='#ladders' className='subtle'>Ladders</a></h2>
        <span id='ladders-total' className='section-meta muted'>
          {renderLaddersMeta(matches24h, totalMatches, slotP1)}
        </span>
      </div>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Ladder</th>
              <th className='num' title='Ranked / total active entries'>Entrants</th>
              <th
                className='num'
                title='Global matches since this ladder last played / starvation limit (4K)'
              >
                Wait
              </th>
              <th title='Highest-scoring next matchup on this ladder (bold = next global pick)'>
                Next
              </th>
              <th
                className='num'
                title={
                  'Showdown slot P1 win rate across games (and exact two-sided ' +
                  'McNemar p-value on blind-pair WL vs. LW splits)'
                }
              >
                P1
              </th>
              <th className='num' title='Matches completed in last 24h / all-time'>Matches</th>
            </tr>
          </thead>
          <tbody id='ladders-tbody'>
            {renderLadderRows(ladders, liveBattle, liveUpdatedAt, now, true)}
          </tbody>
        </table>
      </div>
    </section>
  );
}

