import katex from 'katex';

import * as db from '../db';
import * as fmt from '../static/ui/format';
import * as mmUi from '../static/ui/matchmaking';
import * as util from '../static/util';

import * as arena from './arena';
import {renderClientScript} from './bundle';
import * as ratings from './ratings';

const QUEUE_STEPS = 10;
const ENTRANT_ROLLOUT_STEPS = 25;

function mathml(tex: string): string {
  return katex.renderToString(tex, {
    output: 'mathml',
    displayMode: false,
    trust: false,
    strict: 'ignore',
  });
}

const MATH = {
  lhs: mathml('S_{ij} ='),
  times: mathml('\\times'),
  info: mathml(
    '\\tfrac{1}{2}\\ln\\bigl(1 + v(\\Delta_{ij};\\,\\sigma_\\tau,\\kappa)' +
    '\\,\\mathrm{Var}(\\theta_i - \\theta_j)\\bigr)'
  ),
  // Pad x-height `w` up to cap-height so the vinculum clears `w` instead of crowding the top
  // while subscript `j` stretches the radical downward.
  focus: mathml('\\sqrt{\\vphantom{A}\\mkern1mu w_i w_j\\mkern1mu}'),
  repeat: mathml('\\frac{1}{1 + 0.15\\,m_{ij}}'),
  aging: mathml('\\bigl(1 + 0.50\\,\\tfrac{\\mathrm{wait}}{K}\\bigr)'),
  res: mathml('\\rho_{ij}'),
  wi: mathml('w_i = (1-\\alpha) + 4\\alpha\\,e^{-3.5\\,q_i}'),
  qi: mathml(
    'q_i = \\frac{\\min(\\mathrm{rank}_i,\\,\\mathrm{ucbRank}_i)}{\\max(12,\\,k-1)}'
  ),
  varDiff: mathml(
    '\\mathrm{Var}(\\theta_i - \\theta_j) = \\Sigma_{ii} + \\Sigma_{jj} - 2\\Sigma_{ij}'
  ),
};

const renderAgentCell = mmUi.renderMatchmakingAgentCell;
export const renderMatchupInline = mmUi.renderMatchupInline;
export const formatMillinats = fmt.formatMillinats;
export const renderPickFactors = fmt.renderPickFactors;

function renderFormulaBox(includeAging: boolean, seriesOnly = false): util.Child {
  return (
    <details className='mm-formula-box'>
      <summary className='mm-formula-summary'>
        <span className='mm-formula-arrow' aria-hidden='true'>{'\u25b8'}</span>
        <span className='mm-formula'>
          {util.raw(MATH.lhs)}
          <span
            className='mm-term c-info'
            data-hl='info'
            title='Expected Shannon information gain (millinats)'
          >
            {util.raw(MATH.info)}
          </span>
          {util.raw(MATH.times)}
          <span
            className='mm-term c-focus'
            data-hl='focus'
            title='Top-of-ladder focus (α = 0.45)'
          >
            {util.raw(MATH.focus)}
          </span>
          {util.raw(MATH.times)}
          <span
            className='mm-term c-rep'
            data-hl='rep'
            title='Pairwise repeat damper'
          >
            {util.raw(MATH.repeat)}
          </span>
          <span className={includeAging ? 'mm-aging-term' : 'mm-aging-term hide'}>
            {util.raw(MATH.times)}
            <span
              className='mm-term c-age'
              data-hl='age'
              title='Cross-ladder aging (forced at wait ≥ 4K)'
            >
              {util.raw(MATH.aging)}
            </span>
          </span>
          {util.raw(MATH.times)}
          <span
            className='mm-term c-res'
            data-hl='res'
            title='Runner SSD cache residency (1.15 / 1.05 / 1.00)'
          >
            {util.raw(MATH.res)}
          </span>
        </span>
      </summary>
      <ul className='mm-def-list'>
        <li>
          <strong className='c-info'>Info:</strong> {util.raw(MATH.varDiff)} from MAP Laplace
          covariance (displayed in millinats, ×1000)
        </li>
        <li>
          <strong className='c-focus'>Top-of-ladder focus:</strong> {util.raw(MATH.wi)} with{' '}
          {util.raw(MATH.qi)} (α = 0.45)
        </li>
        <li>
          <strong className='c-rep'>Repeat:</strong> pairwise damper over prior head-to-head
          matches m<sub>ij</sub>
        </li>
        <li className={includeAging ? 'mm-aging-def' : 'mm-aging-def hide'}>
          <strong className='c-age'>Aging:</strong> linear wait boost across active ladders;
          forced at wait ≥ 4K
        </li>
        <li>
          <strong className='c-res'>Cache:</strong> runner SSD residency bonus (
          1.15× both hot, 1.05× one hot, 1.00× cold)
        </li>
      </ul>
      <p className='mm-def-note'>
        <strong>Outcome projection:</strong> <strong>E</strong> updates expected Fisher variance
        (fixed ratings);{' '}
        {seriesOnly ? (
          <>
            <strong>W</strong> (P1 win), <strong>T</strong> (tie), and{' '}
            <strong>L</strong> (P2 win)
          </>
        ) : (
          <>
            <strong>W</strong> (2–0 P1), <strong>T</strong> (1–1), and{' '}
            <strong>L</strong> (0–2 P2)
          </>
        )}{' '}
        re-solve MAP ratings and re-project downstream matchups.
      </p>
    </details>
  );
}

function serializeLadder(l: arena.MatchmakingLadderSummary): mmUi.SerializedMatchmakingLadder {
  const settling = Boolean(l.matchState?.settling);
  return {
    id: l.id,
    name: l.slot.toUpperCase(),
    ...(l.matchState?.ratingModel === 'series' ? {ratingModel: 'series' as const} : {}),
    lastMatchNumber: l.aging.lastMatchNumber,
    anchorIndex: l.anchorIndex,
    ...(settling ? {settling: true} : {}),
    ...(l.matchmakingWeight !== undefined ? {matchmakingWeight: l.matchmakingWeight} : {}),
    ...(l.agentWeightEpoch ? {agentWeightEpoch: l.agentWeightEpoch} : {}),
    ladderMatchCount: l.ladderMatchCount,
    agents: l.agents.map(a => ({
      versionId: a.versionId,
      name: a.name,
      version: a.version,
      ...(a.href ? {href: a.href} : {}),
      hot: a.hot,
      playable: a.playable,
      ...(settling && a.ranked ? {ranked: true} : {}),
      ...(a.matchmakingWeight !== undefined ? {matchmakingWeight: a.matchmakingWeight} : {}),
    })),
    pairs: l.pairs,
  };
}

function renderSsrQueueRows(
  steps: readonly ratings.ProjectedMatchStep[],
  laddersById: ReadonlyMap<string, arena.MatchmakingLadderSummary>,
  showCross: boolean,
  showAging: boolean
): util.Child {
  return steps.map((row, idx) => {
    const ladder = laddersById.get(row.ladderId)!;
    const a = ladder.agents[row.agentI];
    const b = ladder.agents[row.agentJ];
    const bd = row.breakdown;
    const score = showAging ? bd.score : bd.score / Math.max(1e-9, bd.aging);
    return mmUi.renderQueueRowPair({
      row: {
        step: idx,
        ladderName: ladder.slot.toUpperCase(),
        ...(ladder.matchState?.ratingModel === 'series' ? {ratingModel: 'series' as const} : {}),
        p1: {index: row.agentI, agent: a, preElo: a.elo},
        p2: {index: row.agentJ, agent: b, preElo: b.elo},
        mode: 'E',
        breakdown: bd,
        score,
      },
      showCross,
      showAging,
      expanded: false,
    });
  });
}

function renderQueueTable(
  steps: readonly ratings.ProjectedMatchStep[],
  laddersById: ReadonlyMap<string, arena.MatchmakingLadderSummary>,
  opts: {
    hasCrossColumns: boolean;
    showCross: boolean;
    showAging?: boolean;
    weightedNormal?: boolean;
    seriesOnly?: boolean;
  }
): util.Child {
  const {
    hasCrossColumns,
    showCross,
    showAging = showCross,
    weightedNormal = false,
    seriesOnly = false,
  } = opts;
  const outcomeTitle = seriesOnly
    ? 'E: Expected outcome · W: P1 win · T: Tie · L: P2 win'
    : 'E: Expected outcome · W: 2–0 P1 · T: 1–1 · L: 0–2 P2';
  return (
    <div className='table-wrap'>
      <table className='mm-table' id='mm-queue-table'>
        <thead>
          <tr>
            <th title='Projected match order (1 = next scheduled match)'>#</th>
            {hasCrossColumns && (
              <th
                id='mm-ladder-th'
                className={showCross ? undefined : 'hide'}
              >
                Ladder
              </th>
            )}
            <th>Player 1</th>
            <th>Player 2</th>
            <th
              className='center'
              title={outcomeTitle}
            >
              Outcome
            </th>
            <th
              className='num col-info c-info'
              title='Expected Shannon information gain (millinats) from MAP covariance'
            >
              I<span className='pf-full'>nfo</span>
            </th>
            <th
              className='num col-focus c-focus'
              title='Top-of-ladder focus weight √(w_i w_j) (α = 0.45)'
            >
              F<span className='pf-full'>ocus</span>
            </th>
            <th
              className='num col-rep c-rep'
              title='Pairwise repeat damper 1 / (1 + 0.15 m_ij)'
            >
              R<span className='pf-full'>epeat</span>
            </th>
            {hasCrossColumns && (
              <th
                id='mm-age-th'
                className={`num col-age c-age${showAging ? '' : ' hide'}`}
                title={weightedNormal
                  ? 'Cross-ladder aging multiplier 1 + 0.50 × (wait × normalScale / K)'
                  : 'Cross-ladder aging multiplier 1 + 0.50 × (wait / K)'}
              >
                A<span className='pf-full'>ging</span>
              </th>
            )}
            <th
              className='num col-res c-res'
              title='Runner SSD cache residency bonus (1.15× both hot, 1.05× one hot, 1.00× cold)'
            >
              C<span className='pf-full'>ache</span>
            </th>
            <th className='num' title='Effective matchmaking priority score'>Score</th>
          </tr>
        </thead>
        <tbody id='mm-queue-tbody'>
          {renderSsrQueueRows(steps, laddersById, showCross, showAging)}
        </tbody>
      </table>
    </div>
  );
}

function renderDisclosureShell(opts: {
  summary: util.Child;
  includeAging: boolean;
  seriesOnly?: boolean;
  payload: mmUi.MatchmakingClientPayload;
  children: util.Child;
}): util.Child {
  return (
    <section id='matchmaking'>
      <details id='matchmaking-details' className='mm-disclosure'>
        <summary>
          <span className='mm-summary-title'>
            <span className='mm-disclosure-arrow' aria-hidden='true'>{'\u25b8'}</span>
            Matchmaking
          </span>
          <span id='mm-summary' className='mm-summary-meta'>{opts.summary}</span>
        </summary>
        <div className='mm-disclosure-body'>
          {renderFormulaBox(opts.includeAging, opts.seriesOnly)}
          {opts.children}
        </div>
      </details>
      <script type='application/json' id='mm-data'>{util.raw(util.safeJson(opts.payload))}</script>
      {renderClientScript('client-matchmaking')}
    </section>
  );
}

export function renderBattlesSection(
  snapshot: arena.MatchmakingSnapshot,
  initialSlot: 'all' | db.LadderSlot = 'all'
): util.Child {
  const playable = snapshot.playableLadders;
  if (playable.length === 0) return undefined;

  const matchedLadder = initialSlot === 'all'
    ? undefined
    : (playable.find(l => l.slot === initialSlot && l.status === 'active') ??
      playable.find(l => l.slot === initialSlot));
  const scope = matchedLadder ? matchedLadder.id : 'all';
  const showCross = scope === 'all';
  const laddersById = new Map(playable.map(l => [l.id, l]));
  const slotLabelFor = (l: arena.MatchmakingLadderSummary): string => l.slot.toUpperCase();

  const hasWeights = snapshot.hasAnyLadderWeight;
  const hasNormalPool = !hasWeights || snapshot.effectiveNormalWeight > 0;
  const showAging = showCross && hasNormalPool;
  const displayScoreFor = (l: arena.MatchmakingLadderSummary): number => {
    const tp = l.topPair;
    if (!tp) return 0;
    return !hasNormalPool || l.matchmakingWeight !== undefined
      ? tp.breakdown.score / Math.max(1e-9, tp.breakdown.aging)
      : tp.breakdown.score;
  };
  const sortedSummaries = playable.slice().sort((a, b) => {
    if (a.id === snapshot.nextGlobalLadderId) return -1;
    if (b.id === snapshot.nextGlobalLadderId) return 1;
    const pa = a.pausedByWeight ? 1 : 0;
    const pb = b.pausedByWeight ? 1 : 0;
    if (pa !== pb) return pa - pb;
    const wa = a.matchmakingWeight ?? -1;
    const wb = b.matchmakingWeight ?? -1;
    if (wa !== wb) return wb - wa;
    const sa = a.aging.starved ? 1 : 0;
    const sb = b.aging.starved ? 1 : 0;
    if (sa !== sb) return sb - sa;
    return displayScoreFor(b) - displayScoreFor(a);
  });

  const scopedLadder = matchedLadder;
  const queueStates = showCross
    ? playable.map(l => l.matchState!)
    : [{...scopedLadder!.matchState!, matchmakingWeight: undefined}];
  const steps = ratings.projectExpectedMatchQueue(
    queueStates,
    snapshot.globalMatchCount,
    QUEUE_STEPS,
    snapshot.exploit,
    snapshot.agingRate,
    snapshot.maxWaitCycles,
    showCross
      ? {
        ladderWeightEpoch: snapshot.ladderWeightEpoch,
        ladderWeightStep: snapshot.ladderWeightStep,
        configuredLadderWeightTotal: snapshot.configuredLadderWeightTotal,
        hasAnyLadderWeight: snapshot.hasAnyLadderWeight,
      }
      : {}
  );

  const firstStep = steps[0];
  const firstLadder = firstStep ? laddersById.get(firstStep.ladderId) : undefined;
  const summaryNode: util.Child = firstStep && firstLadder ? (
    <>
      {'Next: '}
      {showCross && <><strong>{slotLabelFor(firstLadder)}</strong>{' — '}</>}
      {renderMatchupInline(
        firstLadder.agents[firstStep.agentI],
        firstLadder.agents[firstStep.agentJ]
      )}
    </>
  ) : undefined;

  const payload: mmUi.MatchmakingClientPayload = {
    page: 'battles',
    initialScope: scope,
    globalMatchCount: snapshot.globalMatchCount,
    ...(hasWeights
      ? {
        ladderWeightEpoch: snapshot.ladderWeightEpoch,
        ladderWeightStep: snapshot.ladderWeightStep,
        configuredLadderWeightTotal: snapshot.configuredLadderWeightTotal,
        hasAnyLadderWeight: true,
      }
      : {}),
    exploit: snapshot.exploit,
    agingRate: snapshot.agingRate,
    maxWaitCycles: snapshot.maxWaitCycles,
    hasResidency: snapshot.hasResidency,
    ladders: playable.map(serializeLadder),
  };

  return renderDisclosureShell({
    summary: summaryNode,
    includeAging: showAging,
    payload,
    children: (
      <>
        <div className='mm-subnav-bar'>
          {playable.length > 1 ? (
            <nav className='subnav mm-tab-nav' aria-label='Matchmaking format'>
              <ul>
                <li>
                  <input
                    type='radio'
                    name='mmscope'
                    id='mms-all'
                    value='all'
                    checked={scope === 'all'}
                  />
                  <label htmlFor='mms-all'>All</label>
                </li>
                {playable.map(l => (
                  <>
                    {' — '}
                    <li>
                      <input
                        type='radio'
                        name='mmscope'
                        id={`mms-${l.id}`}
                        value={l.id}
                        data-slot={l.slot}
                        checked={scope === l.id}
                      />
                      <label htmlFor={`mms-${l.id}`} title={l.name}>{slotLabelFor(l)}</label>
                    </li>
                  </>
                ))}
              </ul>
            </nav>
          ) : undefined}
          <button id='mm-reset' type='button' className='link-btn hide'>Reset</button>
        </div>
        <div id='mm-cross-wrap' className={showCross ? undefined : 'hide'}>
          <div className='sub-heading'>Ladders</div>
          <div className='table-wrap'>
            <table className='mm-table' id='mm-cross-table'>
              <thead>
                <tr>
                  <th>Ladder</th>
                  <th className='num' title='Eligible active entrants competing on this ladder'>
                    Active
                  </th>
                  {hasWeights && (
                    <th
                      className='num'
                      title='Target share of arena matches (0% pauses, — shares the normal pool)'
                    >
                      Share
                    </th>
                  )}
                  {hasNormalPool && (
                    <>
                      <th
                        className='num'
                        title={
                          'Global matches since this ladder last played / starvation limit; ' +
                          'forced next at limit'
                        }
                      >
                        Wait
                      </th>
                      <th
                        className='num col-age c-age'
                        title='Cross-ladder aging multiplier for normal-pool ladders'
                      >
                        A<span className='pf-full'>ging</span>
                      </th>
                    </>
                  )}
                  <th title='Highest-scoring next matchup on this ladder'>Top Candidate</th>
                  <th
                    className='num'
                    title={
                      !hasNormalPool
                        ? 'Top candidate priority score (Info × Focus × Repeat × Cache)'
                        : 'Top candidate effective priority score ' +
                          '(Info × Focus × Repeat × Aging × Cache)'
                    }
                  >
                    Score
                  </th>
                </tr>
              </thead>
              <tbody id='mm-cross-tbody'>
                {sortedSummaries.map(l => {
                  const isNormal = l.matchmakingWeight === undefined && !l.pausedByWeight;
                  const pct = isNormal && l.aging.maxWait > 0
                    ? Math.min(100, Math.round((l.aging.wait / l.aging.maxWait) * 100))
                    : 0;
                  const fillCls =
                    l.aging.starved || pct >= 80 ? 'danger' : pct >= 50 ? 'warn' : 'ok';
                  const tp = l.topPair;
                  const isNextGlobal = l.id === snapshot.nextGlobalLadderId;
                  const isPaused = Boolean(l.pausedByWeight);
                  const displayScore = tp ? displayScoreFor(l) : undefined;
                  return (
                    <tr className={isPaused ? 'secondary' : undefined}>
                      <td title={l.name}>
                        {isNextGlobal ? <strong>{slotLabelFor(l)}</strong> : slotLabelFor(l)}
                      </td>
                      <td className='num'>{l.activeCount}</td>
                      {hasWeights && (
                        <td
                          className='num'
                          title={
                            l.matchmakingWeight !== undefined
                              ? (l.matchmakingWeight === 0
                                ? 'Paused (0% of arena matches)'
                                : `${l.matchmakingWeight}% of arena matches`)
                              : (isPaused
                                ? 'Paused (normal pool is 0%)'
                                : `Normal pool (${snapshot.effectiveNormalWeight}% shared)`)
                          }
                        >
                          {l.matchmakingWeight !== undefined
                            ? (l.matchmakingWeight === 0
                              ? <span className='muted'>0%</span>
                              : <strong>{l.matchmakingWeight}%</strong>)
                            : <span className='muted'>{isPaused ? '0%' : '—'}</span>}
                        </td>
                      )}
                      {hasNormalPool && (
                        isNormal ? (
                          <>
                            <td className='num'>
                              <span className='mini-bar-wrap'>
                                <span className='mini-bar'>
                                  <span
                                    className={`mini-bar-fill ${fillCls}`}
                                    style={`width:${pct}%`}
                                  />
                                </span>
                                <span className='mini-bar-val'>
                                  {l.aging.wait}/{l.aging.maxWait}
                                </span>
                              </span>
                            </td>
                            <td className='num col-age'>{l.aging.multiplier.toFixed(2)}×</td>
                          </>
                        ) : (
                          <>
                            <td className='num'><span className='muted'>—</span></td>
                            <td className='num col-age'><span className='muted'>—</span></td>
                          </>
                        )
                      )}
                      <td>
                        {tp
                          ? renderMatchupInline(l.agents[tp.agentI], l.agents[tp.agentJ])
                          : <span className='muted'>—</span>}
                      </td>
                      <td className='num'>
                        {displayScore !== undefined
                          ? (isNextGlobal
                            ? <strong>{formatMillinats(displayScore)}</strong>
                            : formatMillinats(displayScore))
                          : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <div className='sub-heading' id='mm-queue-heading'>
          {showCross ? 'Queue' : `${slotLabelFor(scopedLadder!)} Queue`}
        </div>
        {renderQueueTable(steps, laddersById, {
          hasCrossColumns: true,
          showCross,
          showAging,
          weightedNormal: hasWeights && hasNormalPool,
        })}
      </>
    ),
  });
}

export function renderLadderSection(
  snapshot: arena.MatchmakingSnapshot,
  ladderId: string
): util.Child {
  const ladder = snapshot.playableLadders.find(l => l.id === ladderId);
  if (!ladder?.matchState || !ladder.evaluation) return undefined;

  const laddersById = new Map([[ladder.id, ladder]]);
  const rollout = ratings.projectExpectedMatchQueue(
    [{...ladder.matchState, matchmakingWeight: undefined}],
    snapshot.globalMatchCount,
    ENTRANT_ROLLOUT_STEPS,
    snapshot.exploit,
    snapshot.agingRate,
    snapshot.maxWaitCycles
  );
  const queueSteps = rollout.slice(0, QUEUE_STEPS);

  const firstSeen = new Array<number | undefined>(ladder.agents.length);
  const addedCounts = new Int32Array(ladder.agents.length);
  rollout.forEach((s, idx) => {
    if (firstSeen[s.agentI] === undefined) firstSeen[s.agentI] = idx + 1;
    if (firstSeen[s.agentJ] === undefined) firstSeen[s.agentJ] = idx + 1;
    addedCounts[s.agentI]++;
    addedCounts[s.agentJ]++;
  });
  let maxAdded = 1;
  for (const count of addedCounts) {
    if (count > maxAdded) maxAdded = count;
  }

  const playableIndices = ladder.matchState.activeAgentIndices.slice().sort(
    (a, b) => ladder.agents[b].elo - ladder.agents[a].elo || a - b
  );
  const entrantIndices = ladder.agents
    .map((a, idx) => (a.playable || a.pausedByWeight ? idx : -1))
    .filter(idx => idx >= 0)
    .sort((a, b) => ladder.agents[b].elo - ladder.agents[a].elo || a - b);

  const hasAgentWeights = entrantIndices.some(
    i => ladder.agents[i].matchmakingWeight !== undefined
  );

  const firstStep = queueSteps[0];
  const summaryNode: util.Child = firstStep ? (
    <>
      {'Next: '}
      {renderMatchupInline(ladder.agents[firstStep.agentI], ladder.agents[firstStep.agentJ])}
    </>
  ) : undefined;

  const payload: mmUi.MatchmakingClientPayload = {
    page: 'ladder',
    initialScope: ladder.id,
    globalMatchCount: snapshot.globalMatchCount,
    exploit: snapshot.exploit,
    agingRate: snapshot.agingRate,
    maxWaitCycles: snapshot.maxWaitCycles,
    hasResidency: snapshot.hasResidency,
    ladders: [serializeLadder(ladder)],
  };

  const isSeries = ladder.matchState.ratingModel === 'series';
  return renderDisclosureShell({
    summary: summaryNode,
    includeAging: false,
    seriesOnly: isSeries,
    payload,
    children: (
      <>
        <div className='mm-subnav-bar'>
          <nav className='subnav mm-tab-nav' aria-label='Matchmaking view'>
            <ul>
              <li>
                <input type='radio' name='mmtab' id='mm-tab-queue' value='queue' checked />
                <label htmlFor='mm-tab-queue'>Queue</label>
              </li>
              {' — '}
              <li>
                <input type='radio' name='mmtab' id='mm-tab-entrants' value='entrants' />
                <label htmlFor='mm-tab-entrants'>Entrants</label>
              </li>
              {' — '}
              <li>
                <input type='radio' name='mmtab' id='mm-tab-pairs' value='pairs' />
                <label htmlFor='mm-tab-pairs'>Pairs</label>
              </li>
            </ul>
          </nav>
          <button id='mm-reset' type='button' className='link-btn hide'>Reset</button>
        </div>
        <div id='mm-pane-queue'>
          {renderQueueTable(queueSteps, laddersById, {
            hasCrossColumns: false,
            showCross: false,
            seriesOnly: isSeries,
          })}
        </div>
        <div id='mm-pane-entrants' className='hide'>
          <util.PaginatedTable
            className='mm-table'
            tbodyId='mm-entrants-tbody'
            head={
              <tr>
                <th>Agent</th>
                <th className='num' title='Current MAP Elo and 95% confidence interval'>
                  Elo
                </th>
                <th className='num'>Matches</th>
                <th
                  className='num'
                  title='Current rating rank / optimistic upper-confidence-bound rank (θ + 1.5σ)'
                >
                  Rank / UCB
                </th>
                <th
                  className='num col-focus c-focus'
                  title='Per-entrant top-of-ladder focus weight w_i (α = 0.45)'
                >
                  F<span className='pf-full'>ocus</span>
                </th>
                {hasAgentWeights && (
                  <th
                    className='num'
                    title='Reserved featured-match share on this ladder (0% pauses, — = normal)'
                  >
                    Share
                  </th>
                )}
                <th
                  className='num'
                  title={
                    `First projected match slot (1–${ENTRANT_ROLLOUT_STEPS}) featuring this ` +
                      `entrant (— if not in next ${ENTRANT_ROLLOUT_STEPS})`
                  }
                >
                  Next
                </th>
                <th
                  title={
                    `Projected appearances in the next ${ENTRANT_ROLLOUT_STEPS} matches on ` +
                      'this ladder (% of matches)'
                  }
                >
                  Next {ENTRANT_ROLLOUT_STEPS}
                </th>
              </tr>
            }
            pager={{
              id: 'mm-entrants-pager',
              label: 'Entrants pagination',
              total: entrantIndices.length,
              singular: 'entrant',
              plural: 'entrants',
            }}
          >
            {entrantIndices.map((i, idx) => {
              const a = ladder.agents[i];
              const isPaused = Boolean(a.pausedByWeight);
              const nextSlot = firstSeen[i];
              const added = addedCounts[i];
              const sharePct = Math.round((added / ENTRANT_ROLLOUT_STEPS) * 100);
              const pctWidth = Math.round((added / maxAdded) * 100);
              const rowCls = [
                idx >= util.TABLE_PAGE_SIZE ? 'hide' : '',
                isPaused ? 'secondary' : '',
              ].filter(Boolean).join(' ') || undefined;
              return (
                <tr className={rowCls}>
                  <td>{renderAgentCell(a, false, true)}</td>
                  <td className='num' data-elo={String(a.elo)} data-matches={String(a.matches)}>
                    <span className='elo-val'>{Math.round(a.elo)}</span>{' '}
                    <span className='muted'>±{Math.round(1.96 * a.se)}</span>
                  </td>
                  <td className='num'>{a.matches}</td>
                  <td className='num'>
                    {isPaused
                      ? <span className='muted'>—</span>
                      : (
                        `#${ladder.evaluation!.rank[i] + 1} / ` +
                        `#${ladder.evaluation!.ucbRank[i] + 1}`
                      )}
                  </td>
                  <td className='num col-focus'>
                    {isPaused
                      ? <span className='muted'>—</span>
                      : `${ladder.evaluation!.topWeight[i].toFixed(2)}×`}
                  </td>
                  {hasAgentWeights && (
                    <td
                      className='num'
                      title={
                        a.matchmakingWeight === 0
                          ? 'Paused on this ladder (0%)'
                          : a.matchmakingWeight !== undefined
                            ? `${a.matchmakingWeight}% reserved featured-match share`
                            : 'Normal ladder matchmaking'
                      }
                    >
                      {a.matchmakingWeight !== undefined
                        ? (a.matchmakingWeight === 0
                          ? <span className='muted'>0%</span>
                          : <strong>{a.matchmakingWeight}%</strong>)
                        : <span className='muted'>—</span>}
                    </td>
                  )}
                  <td className='num'>
                    {nextSlot === 1
                      ? <strong>1</strong>
                      : nextSlot !== undefined
                        ? String(nextSlot)
                        : (
                          <span
                            className='muted'
                            title={
                              `Not projected within the next ${ENTRANT_ROLLOUT_STEPS} matches`
                            }
                          >
                            —
                          </span>
                        )}
                  </td>
                  <td>
                    <span className='mini-bar-wrap'>
                      <span className='mini-bar'>
                        <span className='mini-bar-fill' style={`width:${pctWidth}%`} />
                      </span>
                      <span>+{added}</span> <span className='muted'>({sharePct}%)</span>
                    </span>
                  </td>
                </tr>
              );
            })}
          </util.PaginatedTable>
        </div>
        <div id='mm-pane-pairs' className='hide'>
          <div className='mm-pairs-filter'>
            <select
              id='mm-pair-filter'
              className='min-select'
              aria-label='Filter pairs by agent'
            >
              <option value='all'>All agents</option>
              {playableIndices.map(i => {
                const a = ladder.agents[i];
                return <option value={String(i)}>{a.name} {a.version}</option>;
              })}
            </select>
          </div>
          <util.PaginatedTable
            className='mm-table'
            tbodyId='mm-pairs-tbody'
            head={
              <tr>
                <th title='Priority rank among eligible pairs'>#</th>
                <th>Pair</th>
                <th className='num' title='Completed head-to-head matches between these versions'>
                  m<sub>ij</sub>
                </th>
                <th className='num' title='Absolute Elo difference between the two versions'>
                  ΔElo
                </th>
                <th
                  className='num'
                  title='Correlated standard error of the pairwise Elo difference'
                >
                  SE(Δ)
                </th>
                <th
                  className='num'
                  title='Expected Fisher information per match at Δ_ij'
                >
                  v(Δ)
                </th>
                <th
                  className='num col-info c-info'
                  title='Expected Shannon information gain (millinats) from MAP covariance'
                >
                  I<span className='pf-full'>nfo</span>
                </th>
                <th
                  className='num col-focus c-focus'
                  title='Top-of-ladder focus weight √(w_i w_j) (α = 0.45)'
                >
                  F<span className='pf-full'>ocus</span>
                </th>
                <th
                  className='num col-rep c-rep'
                  title='Pairwise repeat damper 1 / (1 + 0.15 m_ij)'
                >
                  R<span className='pf-full'>epeat</span>
                </th>
                <th
                  className='num col-res c-res'
                  title={
                    'Runner SSD cache residency bonus ' +
                    '(1.15× both hot, 1.05× one hot, 1.00× cold)'
                  }
                >
                  C<span className='pf-full'>ache</span>
                </th>
                <th className='num' title='Effective matchmaking priority score'>Score</th>
              </tr>
            }
            pager={{
              id: 'mm-pairs-pager',
              label: 'Pairs pagination',
              total: ladder.evaluation.pairs.length,
              singular: 'pair',
              plural: 'pairs',
              server: true,
            }}
          >
            {ladder.evaluation.pairs.slice(0, util.TABLE_PAGE_SIZE).map((p, idx) => {
              const a = ladder.agents[p.agentI];
              const b = ladder.agents[p.agentJ];
              return mmUi.renderPairRow({
                rankNum: idx + 1,
                agentA: a,
                agentB: b,
                diffElo: Math.abs(Math.round(a.elo - b.elo)),
                pair: p,
              });
            })}
          </util.PaginatedTable>
        </div>
      </>
    ),
  });
}
