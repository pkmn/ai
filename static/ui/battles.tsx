import type * as arena from '../../server/arena';
import {Child, Html, raw} from '../dom';

import * as ai from './ai-panel';
import * as fmt from './format';

export interface LadderMetaEntry {
  name: string;
  href: string;
  key?: string;
}

export interface LiveDisplaySeats {
  swapped: boolean;
  p1: arena.LiveSlot;
  p2: arena.LiveSlot;
  activeSlot: 'p1' | 'p2' | undefined;
  winHistory: readonly arena.WinHistoryPoint[] | undefined;
}

export function liveDisplaySeats(live: arena.LiveMatch): LiveDisplaySeats {
  const swapped = live.swapped ?? (live.bestOf === undefined && live.game === 2);
  if (swapped) {
    const activeSlot = live.activeSlot === 'p1'
      ? 'p2'
      : live.activeSlot === 'p2'
        ? 'p1'
        : live.activeSlot;
    return {
      swapped: true,
      p1: live.p2,
      p2: live.p1,
      activeSlot,
      winHistory: ai.swapWinHistory(live.winHistory),
    };
  }
  return {
    swapped: false,
    p1: live.p1,
    p2: live.p2,
    activeSlot: live.activeSlot,
    winHistory: live.winHistory,
  };
}

export function formatLiveStepNode(live: Pick<arena.LiveMatch, 'phase' | 'turn'>): Child {
  if (live.phase === 'init') return <> · Initializing</>;
  if (live.phase === 'preview' || live.turn === 0) return <> · Team Preview</>;
  return <>, Turn {live.turn}</>;
}

// Single shared header for live battles, focus-locked live tickers, focus-locked replays, and
// expanded row replay bars.
export interface BattleGameHeaderProps {
  prefix?: Child;
  ladder?: {name: string; href: string};
  matchId: string;
  matchIdHref?: string;
  game?: number;
  totalGames?: number;
  step?: Child;
  seats?: {p1: fmt.SideDisplayLabel; p2: fmt.SideDisplayLabel};
}

export function BattleGameHeader(props: BattleGameHeaderProps): Html {
  const {prefix, ladder, matchId, matchIdHref, game, totalGames, step, seats} = props;
  return (
    <>
      {prefix && <>{prefix}{' · '}</>}
      {ladder && (
        <>
          <a href={ladder.href} className='subtle'>
            <tt><strong>{ladder.name}</strong></tt>
          </a>
          {' · '}
        </>
      )}
      {matchIdHref ? (
        <a
          href={matchIdHref}
          className='subtle'
          title='Open full live view'
        >
          <code>{matchId}</code>
        </a>
      ) : (
        <code>{matchId}</code>
      )}
      {game !== undefined && totalGames !== undefined && (
        <>
          {' · '}
          <strong>Game {game} / {totalGames}</strong>
        </>
      )}
      {step}
      {seats && (
        <>
          {' '}
          <span className='muted'>
            (P1 {fmt.renderSideLabelNode(seats.p1, false)} vs P2{' '}
            {fmt.renderSideLabelNode(seats.p2, false)})
          </span>
        </>
      )}
    </>
  );
}

export interface BattleGameCardSide {
  label: fmt.SideDisplayLabel;
  won: boolean;
  teamCode?: Child;
  pokemon?: readonly arena.PokemonHealth[];
  telemetry: fmt.GamePlayerTelemetry;
}

export interface BattleGameCardProps {
  title: string;
  outcome: 'W' | 'L' | 'T';
  turns: number;
  endReason: string;
  winnerLabels: {p1: fmt.SideDisplayLabel; p2: fmt.SideDisplayLabel};
  perspectiveSlot?: 'p1' | 'p2';
  p1: BattleGameCardSide;
  p2: BattleGameCardSide;
  chartHtml?: string;
}

function renderBattleDetailLine(seat: 'P1' | 'P2', side: BattleGameCardSide): Child {
  const labelNode = (
    <span>
      {seat} {fmt.renderSideLabelNode(side.label, side.won)}
      {side.teamCode ? <> · {side.teamCode}</> : undefined}
    </span>
  );
  const orbsNode = fmt.renderPokemonOrbsNode(side.pokemon);
  return (
    <div className='battle-detail-line'>
      {orbsNode ? (
        <div className='battle-detail-side'>
          {labelNode}
          {orbsNode}
        </div>
      ) : labelNode}
      {fmt.formatGamePlayerTelemetryNode(side.telemetry)}
    </div>
  );
}

// Single shared game card used for ladder Game 1 / Game 2 details and tournament game/series cards.
export function BattleGameCard(props: BattleGameCardProps): Html {
  const end = fmt.formatEndReasonNode(props.endReason);
  return (
    <div className='battle-detail-card'>
      <div className='battle-detail-title'>
        <span>{props.title}</span>
        <span className='battle-detail-sub'>
          {fmt.formatGameWinnerNode(
            props.outcome,
            props.winnerLabels.p1,
            props.winnerLabels.p2,
            props.perspectiveSlot
          )}{' '}
          · {props.turns} turns
          {end.show ? <> · {end.node}</> : undefined}
        </span>
      </div>
      {renderBattleDetailLine('P1', props.p1)}
      {renderBattleDetailLine('P2', props.p2)}
      {props.chartHtml ? raw(props.chartHtml) : undefined}
    </div>
  );
}

// Renders the inline expandable detail panel inside a ladder battle history table row.
// `P1`/`P2` always reflect actual Pokémon Showdown seats for that game (matching live slot cards,
// replay telemetry, and the Showdown battle viewer): on 2-game blind-pair ladders, Game 1 seats
// Match P1 in `P1` with Team 1 and Match P2 in `P2` with Team 2, while Game 2 swaps seats and
// teams under the identical `@pkmn/sim` PRNG seed; on self-provided-team (`byot`) series ladders,
// P1 and P2 keep their seats across Games 1..N.
export function renderBattleDetailNode(
  m: arena.BattleHistoryEntry,
  opts?: {hideLadder?: boolean; perspectiveSlot?: 'p1' | 'p2'}
): Child {
  const hideLadder = Boolean(opts?.hideLadder);
  const perspectiveSlot = opts?.perspectiveSlot;
  const {p1: p1Side, p2: p2Side} = fmt.sideDisplayLabels(m.p1, m.p2);
  const p1Text = fmt.sideLabelText(p1Side);
  const p2Text = fmt.sideLabelText(p2Side);

  const isByotSeries = m.teamMode === 'byot';
  const hasReplay = m.games.some(g => Boolean(g.logHref));
  const coarseChart = m.teamMode !== 'random';
  const isDeferredPrivate =
    (m.teamMode === 'pools' || m.teamMode === 'byot') &&
    m.ladderStatus !== 'settling' &&
    m.ladderStatus !== 'archived';
  const chartTitle = coarseChart
    ? (isDeferredPrivate
      ? 'Win probability is rounded and slightly jittered on private-team ladders; ' +
        'exact replays are published once the ladder stops accepting entries'
      : 'Win probability is rounded and slightly jittered on private-team ladders')
    : undefined;

  const gameSpecs = m.games.map(g => {
    const swapped = !isByotSeries && g.gameNumber === 2;
    return {
      title: `Game ${g.gameNumber}`,
      game: g,
      swapped,
      seatP1Label: swapped ? p2Side : p1Side,
      seatP2Label: swapped ? p1Side : p2Side,
      seatP1Won: swapped ? g.outcome === 'L' : g.outcome === 'W',
      seatP2Won: swapped ? g.outcome === 'W' : g.outcome === 'L',
      seatP1Stats: swapped ? g.p2 : g.p1,
      seatP2Stats: swapped ? g.p1 : g.p2,
      chartP1Name: swapped ? p2Text : p1Text,
      chartP2Name: swapped ? p1Text : p2Text,
      winHistory: swapped ? ai.swapWinHistory(g.winHistory) : g.winHistory,
    };
  });

  const logAttrs: Record<string, string | undefined> = {};
  for (const g of m.games) {
    if (g.logHref) logAttrs[`data-g${g.gameNumber}-log`] = g.logHref;
  }
  const singleGame = isByotSeries && m.games.length === 1;
  const gridClass = gameSpecs.length >= 3
    ? 'battle-detail-grid bo3-grid'
    : 'battle-detail-grid';

  return (
    <div
      className='battle-detail'
      data-match-id={hasReplay ? m.id : undefined}
      data-p1-name={hasReplay ? p1Side.name : undefined}
      data-p2-name={hasReplay ? p2Side.name : undefined}
      data-p1-version={hasReplay ? p1Side.version : undefined}
      data-p2-version={hasReplay ? p2Side.version : undefined}
      data-total-games={hasReplay && m.games.length !== 2 ? String(m.games.length) : undefined}
      data-same-seats={hasReplay && isByotSeries ? '1' : undefined}
      data-single-game={hasReplay && singleGame ? '1' : undefined}
      {...logAttrs}
    >
      <div className='battle-detail-meta'>
        <span>
          {!hideLadder && m.ladderHref && m.ladderName && (
            <>
              <a href={m.ladderHref} className='subtle'>
                <tt><strong>{m.ladderName}</strong></tt>
              </a>
              {' · '}
            </>
          )}
          <span className='battle-detail-id'>
            <code>{m.id}</code>
            {' · '}
          </span>
          <fmt.Time epoch={m.completedAt} className='muted' />
          {m.durationSeconds !== undefined && m.durationSeconds > 0 && (
            <>
              {' · '}
              <span
                className='muted'
                title={m.durationEstimated ? 'Estimated match wall time' : 'Match wall time'}
              >
                {m.durationEstimated ? '~' : ''}
                {fmt.formatElapsedSeconds(m.durationSeconds)}
              </span>
            </>
          )}
        </span>
      </div>
      <div className={gridClass}>
        {gameSpecs.map(spec => {
          const t1Code = fmt.formatPoolTeamCode(
            m.p1.teamLabel, m.p1.teamAuthor, p1Text, p2Text, 'battle-detail-metric', spec.swapped
          );
          const t2Code = fmt.formatPoolTeamCode(
            m.p2.teamLabel, m.p2.teamAuthor, p1Text, p2Text, 'battle-detail-metric', spec.swapped
          );
          const chartHtml = !spec.game.logHref
            ? ai.renderAiWinChartHtml(spec.winHistory, {
              integerWinPct: coarseChart,
              compact: true,
              title: chartTitle,
              p1Name: spec.chartP1Name,
              p2Name: spec.chartP2Name,
            })
            : '';
          return (
            <BattleGameCard
              title={spec.title}
              outcome={spec.game.outcome}
              turns={spec.game.turns}
              endReason={spec.game.endReason}
              winnerLabels={{p1: p1Side, p2: p2Side}}
              perspectiveSlot={perspectiveSlot}
              p1={{
                label: spec.seatP1Label,
                won: spec.seatP1Won,
                teamCode: t1Code,
                pokemon: spec.seatP1Stats.pokemon,
                telemetry: spec.seatP1Stats,
              }}
              p2={{
                label: spec.seatP2Label,
                won: spec.seatP2Won,
                teamCode: t2Code,
                pokemon: spec.seatP2Stats.pokemon,
                telemetry: spec.seatP2Stats,
              }}
              chartHtml={chartHtml}
            />
          );
        })}
      </div>
    </div>
  );
}

export function battleInlineDetailHtml(
  m: arena.BattleHistoryEntry,
  opts?: {hideLadder?: boolean; perspectiveSlot?: 'p1' | 'p2'}
): string {
  return String(renderBattleDetailNode(m, opts));
}

export function renderBattleHistoryRowPair(opts: {
  match: arena.BattleHistoryEntry;
  nowSeconds: number;
  ladderMeta: Readonly<Record<string, LadderMetaEntry>>;
  resolveHref: fmt.AgentHrefResolver;
  expanded?: boolean;
}): Child {
  const {match: m, nowSeconds, ladderMeta, resolveHref, expanded = false} = opts;
  const r = fmt.renderMatchOutcomeDisplay(m.category);
  const mKey = ladderMeta[m.ladderId]?.key ?? ladderMeta[m.slot]?.key ?? m.slot;
  const p1Href = resolveHref(m.p1.slug, m.p1.name, mKey, m.p1.version);
  const p2Href = resolveHref(m.p2.slug, m.p2.name, mKey, m.p2.version);

  const b1 = Math.round(Math.min(...m.games.map(g => g.p1.bankSeconds)));
  const b2 = Math.round(Math.min(...m.games.map(g => g.p2.bankSeconds)));
  const reasonSuffix = m.games.some(g => fmt.isAbnormalEndReason(g.endReason))
    ? ` · End: ${m.games.map(g => g.endReason).join('/')}`
    : '';
  const cpuSuffix = m.p1.cpuCores !== undefined && m.p2.cpuCores !== undefined
    ? ` · ${m.p1.cpuCores.toFixed(1)}/${m.p2.cpuCores.toFixed(1)} CPU`
    : '';
  const hasGpu =
    (m.p1.gpuPercent !== undefined && Math.round(m.p1.gpuPercent) > 0) ||
    (m.p2.gpuPercent !== undefined && Math.round(m.p2.gpuPercent) > 0);
  const gpuSuffix = hasGpu
    ? ` · ${Math.round(m.p1.gpuPercent ?? 0)}%/${Math.round(m.p2.gpuPercent ?? 0)}% GPU`
    : '';
  const tip =
    `${m.category} · ${Math.round(m.p1.meanTurnMillis)}ms/` +
    `${Math.round(m.p2.meanTurnMillis)}ms · Bank ${b1}s/${b2}s · RAM ` +
    `${Math.round(m.p1.peakRam).toLocaleString('en-US')}M/` +
    `${Math.round(m.p2.peakRam).toLocaleString('en-US')}M` +
    `${cpuSuffix}${gpuSuffix}${reasonSuffix}`;

  const rel = fmt.formatRelativeTime(nowSeconds, m.completedAt);
  return (
    <>
      <tr
        id={m.id}
        className={expanded ? 'battle-row expanded' : 'battle-row'}
        data-fmt={m.slot}
        tabIndex={0}
        aria-expanded={expanded ? 'true' : 'false'}
      >
        <td>
          <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
          <code className='battle-id-full'>{m.id}</code>
          <tt className='battle-id-short'>{m.slot.toUpperCase()}</tt>
        </td>
        <td>
          {fmt.renderAgentLink(m.p1.name, p1Href, r.p1Win)}{' '}
          <code className='muted'>{m.p1.version}</code>
          {fmt.renderEloDeltaNode(m.p1)}
        </td>
        <td>
          {fmt.renderAgentLink(m.p2.name, p2Href, r.p2Win)}{' '}
          <code className='muted'>{m.p2.version}</code>
          {fmt.renderEloDeltaNode(m.p2)}
        </td>
        <td className='center' title={tip}>{r.node}</td>
        <td
          className='num muted'
          data-ts={m.completedAt}
          {...fmt.localizedTitle([{epoch: m.completedAt}])}
        >
          {rel}
        </td>
      </tr>
      <tr
        className={expanded ? 'battle-detail-row' : 'battle-detail-row hide'}
        data-detail-for={m.id}
      >
        <td colSpan={5}>{renderBattleDetailNode(m)}</td>
      </tr>
    </>
  );
}

function renderLiveGame1Side(opts: {
  key: 'p1' | 'p2';
  live: arena.LiveMatch;
  matchLabels: {p1: fmt.SideDisplayLabel; p2: fmt.SideDisplayLabel};
  side: arena.LiveGameSummarySide;
  won: boolean;
  ladderKey?: string;
  resolveHref: fmt.AgentHrefResolver;
}): Child {
  const {key, live, matchLabels, side, won, ladderKey, resolveHref} = opts;
  const slotMeta = live[key];
  const href = resolveHref(slotMeta.slug, slotMeta.name, ladderKey, slotMeta.version);
  return (
    <div className='live-g1-side'>
      <div className='live-g1-top'>
        <span>
          {key.toUpperCase()} {fmt.renderAgentLink(slotMeta.name, href, won)}{' '}
          <code className='muted'>{slotMeta.version}</code>
        </span>
        {fmt.renderPokemonOrbsNode(side.pokemon)}
      </div>
      {fmt.formatGamePlayerTelemetryNode(
        {
          meanTurnMillis: side.meanTurnMillis,
          bankSeconds: side.bankSeconds,
          peakRam: side.ram,
          cpuCores: side.cpuCores,
          gpuPercent: side.gpuPercent,
          initMillis: side.initMillis,
          teamPreviewMillis: side.teamPreviewMillis,
        },
        {
          className: 'live-g1-telemetry',
          metricClass: '',
          labelSeparator: ': ',
          ramTitle: 'Physical memory (14 GiB limit)',
          suffix: fmt.formatPoolTeamCode(
            side.team,
            side.teamAuthor,
            fmt.sideLabelText(matchLabels.p1),
            fmt.sideLabelText(matchLabels.p2),
            undefined,
            false
          ),
        }
      )}
    </div>
  );
}

function renderLivePriorGameSummaries(
  live: arena.LiveMatch,
  matchLabels: {p1: fmt.SideDisplayLabel; p2: fmt.SideDisplayLabel},
  ladderKey: string | undefined,
  resolveHref: fmt.AgentHrefResolver
): Child {
  const summaries = live.summaries;
  if (!summaries || summaries.length === 0) return undefined;
  return summaries.map((summary, idx) => {
    const gameOutcome: 'W' | 'L' | 'T' =
      summary.winnerSlot === 'p1' ? 'W' : summary.winnerSlot === 'p2' ? 'L' : 'T';
    const winnerNode = fmt.formatGameWinnerNode(gameOutcome, matchLabels.p1, matchLabels.p2);
    const end = summary.endReason ? fmt.formatEndReasonNode(summary.endReason) : undefined;
    return (
      <div className='live-g1' id={idx === 0 ? 'live-g1' : `live-g${idx + 1}`}>
        <div className='live-g1-head'>
          <span className='live-g1-label'>Game {idx + 1}</span>
          <span>
            {winnerNode} · {summary.turns} turns
            {end?.show ? <> · {end.node}</> : undefined}
          </span>
        </div>
        {summary.p1 && summary.p2 ? (
          <div className='live-g1-grid'>
            {renderLiveGame1Side({
              key: 'p1',
              live,
              matchLabels,
              side: summary.p1,
              won: summary.winnerSlot === 'p1',
              ladderKey,
              resolveHref,
            })}
            {renderLiveGame1Side({
              key: 'p2',
              live,
              matchLabels,
              side: summary.p2,
              won: summary.winnerSlot === 'p2',
              ladderKey,
              resolveHref,
            })}
          </div>
        ) : undefined}
      </div>
    );
  });
}

function renderLiveSlotCard(opts: {
  key: 'p1' | 'p2';
  live: arena.LiveMatch;
  seats: LiveDisplaySeats;
  matchLabels: {p1: fmt.SideDisplayLabel; p2: fmt.SideDisplayLabel};
  nowSeconds: number;
  ladderKey?: string;
  resolveHref: fmt.AgentHrefResolver;
}): Child {
  const {key, live, seats, matchLabels, nowSeconds, ladderKey, resolveHref} = opts;
  const slotData = seats[key];
  const isInit = live.phase === 'init';
  const isPreview = live.phase === 'preview';
  const isRunning = seats.activeSlot === key;
  const timer = fmt.timerSettingsForFormat(live.format);
  const elapsed = isRunning ? Math.max(0, nowSeconds - live.turnStartedAt) : 0;
  const pausedTurnMax = isPreview ? timer.maxFirstTurnSeconds : timer.maxPerTurnSeconds;
  const budget = isRunning
    ? Math.round(live.turnBudgetSeconds)
    : (isInit ? 60 : Math.min(Math.round(slotData.bankSeconds), pausedTurnMax));
  const bank = isRunning && !isInit && !(timer.timeoutAutoChoose && isPreview)
    ? Math.max(0, Math.round(slotData.bankSeconds - elapsed))
    : Math.round(slotData.bankSeconds);
  const inc = Math.round(live.incrementSeconds);
  const ramPct = ((slotData.ram / 14336) * 100).toFixed(1);
  const href = resolveHref(slotData.slug, slotData.name, ladderKey, slotData.version);

  const badge = isRunning ? (
    <span
      className='state-running'
      id={`state-${key}`}
      title={isInit ? 'Initializing (60s startup grace)' : 'Currently thinking'}
    >
      {'\u25cf'} {isInit ? 'INITIALIZING' : 'RUNNING'}
    </span>
  ) : undefined;

  const timerTitle = timer.timeoutAutoChoose
    ? `60s init grace + Pokémon Showdown VGC timer: ${timer.startingSeconds}s Your Time, ` +
      `${timer.maxFirstTurnSeconds}s preview, ${timer.maxPerTurnSeconds}s/turn`
    : `60s init grace + Pokémon Showdown timer: ${timer.startingSeconds}s ` +
      `max bank, ${timer.graceSeconds}s grace, +${inc}s/turn`;
  const stepLabel = isInit ? 'Init' : 'Turn';
  const turnCls = isRunning ? 'yes' : 'muted';
  const ramText = `${Math.round(slotData.ram).toLocaleString('en-US')} MiB`;

  return (
    <div className={`slot-card ${isRunning ? 'running' : 'paused'}`} id={`slot-${key}`}>
      <div className='slot-top'>
        <span>
          {key.toUpperCase()} {fmt.renderAgentLink(slotData.name, href, true)}{' '}
          <code className='muted'>{slotData.version}</code>
        </span>
        {fmt.renderPokemonOrbsNode(slotData.pokemon)}
        {badge}
      </div>
      <div className='slot-timers' title={timerTitle}>
        <span>
          {stepLabel}: <strong id={`turn-${key}`} className={turnCls}>{elapsed}s</strong>{' '}
          <span className='muted'>/ {budget}s</span>
        </span>
        <span>
          Bank: <strong id={`bank-${key}`}>{bank}s</strong>
          {inc > 0 && <>{' '}<span className='muted'>(+{inc}s/turn)</span></>}
        </span>
      </div>
      <div className='slot-telemetry'>
        <span className='telemetry-group'>
          <span>Last: {Math.round(slotData.lastTurnMillis)} ms</span>
          <span>Mean: {Math.round(slotData.meanTurnMillis)} ms/turn</span>
        </span>
        <span className='telemetry-group'>
          <span title='Physical memory (14 GiB limit)'>
            RAM: {ramText} ({ramPct}%)
          </span>
          {slotData.cpuCores !== undefined && slotData.cpuCores > 0 && (
            <span title='CPU utilization (effective cores)'>
              {slotData.cpuCores.toFixed(1)} CPU
            </span>
          )}
          {slotData.gpuPercent !== undefined && Math.round(slotData.gpuPercent) > 0 && (
            <span title='GPU utilization'>
              {Math.round(slotData.gpuPercent)}% GPU
            </span>
          )}
        </span>
        {fmt.formatPoolTeamCode(
          slotData.team,
          slotData.teamAuthor,
          fmt.sideLabelText(matchLabels.p1),
          fmt.sideLabelText(matchLabels.p2),
          undefined,
          seats.swapped
        )}
      </div>
      {(live.p1.info || live.p2.info) && (
        <div
          className='slot-ai'
          title={live.coarseTelemetry
            ? 'Live telemetry is rounded and slightly jittered on private-team ladders; ' +
              'exact stats are recorded after the game'
            : undefined}
        >
          {raw(
            ai.renderAiStatsHtml(key, slotData.info, {integerWinPct: Boolean(live.coarseTelemetry)})
          )}
        </div>
      )}
    </div>
  );
}

export function renderLiveIdleMessage(
  liveDoc: arena.LiveDocument | undefined,
  resolveHref: fmt.AgentHrefResolver
): Child {
  const smoke = liveDoc?.smokeTesting;
  const idleBody: Child = liveDoc?.stale
    ? 'Arena is offline or idle.'
    : smoke
      ? (
        <>
          <span className='yes'>{'\u25cf'}</span> Testing a submission for{' '}
          {fmt.renderAgentLink(smoke.name, resolveHref(smoke.slug, smoke.name), true)}
          {' — ladder battles will resume shortly.'}
        </>
      )
      : 'No battle currently running.';
  return (
    <>
      {idleBody}
      {liveDoc?.runningTournament ? (
        <>
          {' · '}
          <a href={liveDoc.runningTournament.href} className='subtle'>
            <strong>{'\u25cf'} Watch {liveDoc.runningTournament.name} live</strong>
          </a>
        </>
      ) : undefined}
    </>
  );
}

export function renderLivePanelInnerNode(opts: {
  liveDoc: arena.LiveDocument | undefined;
  nowSeconds: number;
  resolveHref: fmt.AgentHrefResolver;
  ladderMeta?: Readonly<Record<string, LadderMetaEntry>>;
  matchIdHref?: string;
  hidePickReason?: boolean;
  hidePickAging?: boolean;
  aiMetric?: ai.AiChartMetric;
}): Child {
  const {
    liveDoc, nowSeconds, resolveHref, ladderMeta = {}, matchIdHref, hidePickReason, hidePickAging,
    aiMetric,
  } = opts;
  if (!liveDoc?.live || liveDoc.stale) {
    return (
      <div className='live-idle muted'>
        {renderLiveIdleMessage(liveDoc, resolveHref)}
      </div>
    );
  }

  const l = liveDoc.live;
  const hbAge = Math.max(0, nowSeconds - liveDoc.updatedAt);
  const liveLadder = ladderMeta[l.ladderId] ?? (l.slot ? ladderMeta[l.slot] : undefined);
  const liveKey = liveLadder?.key ?? l.slot;
  const seats = liveDisplaySeats(l);
  const matchLabels = fmt.sideDisplayLabels(l.p1, l.p2);
  const seatLabels = seats.swapped
    ? {p1: matchLabels.p2, p2: matchLabels.p1}
    : matchLabels;
  const liveAiHtml = ai.renderAiPanelHtml(
    seatLabels.p1.name,
    seatLabels.p2.name,
    seats.p1.info,
    seats.p2.info,
    seats.winHistory,
    {
      showStrip: false,
      activeTurn: l.turn,
      integerWinPct: Boolean(l.coarseTelemetry),
      metric: aiMetric,
      p1Version: seatLabels.p1.version,
      p2Version: seatLabels.p2.version,
    }
  );

  return (
    <>
      <div className='live-header'>
        <span>
          <BattleGameHeader
            ladder={liveLadder}
            matchId={l.matchId}
            matchIdHref={matchIdHref}
            game={l.bestOf === 1 ? undefined : l.game}
            totalGames={l.bestOf === 1 ? undefined : (l.bestOf ?? 2)}
            step={formatLiveStepNode(l)}
          />
        </span>
        <span className='muted'>
          {l.startedAt !== undefined && l.startedAt > 0 && (
            <>
              <span {...fmt.localizedTitle([{prefix: 'Started ', epoch: l.startedAt}])}>
                Elapsed <span id='live-elapsed'>
                  {fmt.formatElapsedSeconds(Math.max(0, nowSeconds - l.startedAt))}
                </span>
              </span>
              {' · '}
            </>
          )}
          Updated <span id='hb-age'>{hbAge}s</span> ago
        </span>
      </div>
      {renderLivePriorGameSummaries(l, matchLabels, liveKey, resolveHref)}
      <div className='slots-grid'>
        {renderLiveSlotCard({
          key: 'p1', live: l, seats, matchLabels, nowSeconds, ladderKey: liveKey, resolveHref,
        })}
        {renderLiveSlotCard({
          key: 'p2', live: l, seats, matchLabels, nowSeconds, ladderKey: liveKey, resolveHref,
        })}
      </div>
      {liveAiHtml ? (
        <div className='ai-panel' data-ai-metric={aiMetric}>{raw(liveAiHtml)}</div>
      ) : undefined}
      {!hidePickReason && l.pick && fmt.renderPickReason(l.pick, {showAging: !hidePickAging})}
    </>
  );
}

export function renderFocusLockedParts(opts: {
  state: arena.LiveDocument | undefined;
  shownLive: arena.LiveMatch;
  viewerPlaybackState: string;
  hasViewerLines: (l: arena.LiveMatch | undefined) => boolean;
  ladderMeta: Readonly<Record<string, LadderMetaEntry>>;
  resolveHref: fmt.AgentHrefResolver;
}): {tickerInfoHtml: string; btnLabel: string; replayHeadHtml: string} {
  const {state, shownLive, viewerPlaybackState, hasViewerLines, ladderMeta, resolveHref} = opts;
  const l = state && !state.stale ? state.live : undefined;
  let tickerInfoHtml: string;
  let btnLabel: string;
  if (l) {
    const sameMatch = l.matchId === shownLive.matchId;
    const liveLadder = ladderMeta[l.ladderId] ?? (l.slot ? ladderMeta[l.slot] : undefined);
    const liveLabels = fmt.sideDisplayLabels(l.p1, l.p2);
    const liveSeats = liveDisplaySeats(l).swapped
      ? {p1: liveLabels.p2, p2: liveLabels.p1}
      : liveLabels;
    tickerInfoHtml = String(
      <>
        <span className='live-pill'>{'\u25cf'} LIVE</span>
        <span>
          <BattleGameHeader
            ladder={liveLadder}
            matchId={l.matchId}
            game={l.bestOf === 1 ? undefined : l.game}
            totalGames={l.bestOf === 1 ? undefined : (l.bestOf ?? 2)}
            step={formatLiveStepNode(l)}
            seats={liveSeats}
          />
        </span>
      </>
    );
    btnLabel = hasViewerLines(l)
      ? (sameMatch ? `Jump to live (Game ${l.game}) →` : 'Jump to live →')
      : 'Return to live →';
  } else {
    tickerInfoHtml = String(
      <span className='muted'>{renderLiveIdleMessage(state, resolveHref)}</span>
    );
    btnLabel = 'Return to live →';
  }

  const shownLadder =
    ladderMeta[shownLive.ladderId] ?? (shownLive.slot ? ladderMeta[shownLive.slot] : undefined);
  const shownLabels = fmt.sideDisplayLabels(shownLive.p1, shownLive.p2);
  const shownSeats = liveDisplaySeats(shownLive).swapped
    ? {p1: shownLabels.p2, p2: shownLabels.p1}
    : shownLabels;
  const replayLabel = viewerPlaybackState === 'finished' ? 'Replay finished' : 'Replay';
  const replayHeadHtml = String(
    <span>
      <BattleGameHeader
        prefix={<strong>{replayLabel}</strong>}
        ladder={shownLadder}
        matchId={shownLive.matchId}
        game={shownLive.bestOf === 1 ? undefined : shownLive.game}
        totalGames={shownLive.bestOf === 1 ? undefined : (shownLive.bestOf ?? 2)}
        seats={shownSeats}
      />
    </span>
  );
  return {tickerInfoHtml, btnLabel, replayHeadHtml};
}

export interface LivePanelClockState {
  updatedAt?: number;
  startedAt?: number;
  turnStartedAt?: number;
  activeSlot?: 'p1' | 'p2';
  phase?: arena.LivePhase;
  format?: string;
  p1Bank?: number;
  p2Bank?: number;
}

export function tickLivePanelClocks(
  root: ParentNode,
  meta: LivePanelClockState,
  nowSeconds: number
): void {
  const hbEl = root.querySelector('#hb-age');
  if (hbEl && typeof meta.updatedAt === 'number') {
    hbEl.textContent = `${Math.max(0, nowSeconds - meta.updatedAt)}s`;
  }
  const elapsedEl = root.querySelector('#live-elapsed');
  if (elapsedEl && typeof meta.startedAt === 'number' && meta.startedAt > 0) {
    elapsedEl.textContent = fmt.formatElapsedSeconds(Math.max(0, nowSeconds - meta.startedAt));
  }
  if (meta.activeSlot && typeof meta.turnStartedAt === 'number') {
    const key = meta.activeSlot;
    const dt = Math.max(0, nowSeconds - meta.turnStartedAt);
    const turnEl = root.querySelector(`#turn-${key}`);
    const bankEl = root.querySelector(`#bank-${key}`);
    const isVgcPreview =
      meta.phase === 'preview' &&
      fmt.timerSettingsForFormat(meta.format || '').timeoutAutoChoose;
    if (turnEl) turnEl.textContent = `${dt}s`;
    const bankBase = key === 'p1' ? meta.p1Bank : meta.p2Bank;
    if (bankEl && meta.phase !== 'init' && !isVgcPreview && typeof bankBase === 'number') {
      bankEl.textContent = `${Math.max(0, Math.round(bankBase - dt))}s`;
    }
  }
}
