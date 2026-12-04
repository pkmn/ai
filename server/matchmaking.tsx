import katex from 'katex';

import * as db from '../db';
import * as util from '../static/util';

import * as arena from './arena';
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
    '\\tfrac{1}{2}\\ln\\bigl(1 + v(\\Delta_{ij};\\,\\nu_0,\\nu_1)' +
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

function renderAgentCell(
  agent: Pick<arena.MatchmakingAgentData, 'name' | 'version' | 'href'>,
  bold = false
): util.Child {
  const label = bold ? <strong>{agent.name}</strong> : agent.name;
  return (
    <>
      {agent.href ? <a href={agent.href} className='subtle'>{label}</a> : label}{' '}
      <code className='muted'>{agent.version}</code>
    </>
  );
}

export function renderMatchupInline(
  a: Pick<arena.MatchmakingAgentData, 'name' | 'version' | 'href'>,
  b: Pick<arena.MatchmakingAgentData, 'name' | 'version' | 'href'>,
  bold = false
): util.Child {
  return (
    <>
      {renderAgentCell(a, bold)}{' '}
      <span className='muted'>vs.</span>{' '}
      {renderAgentCell(b, bold)}
    </>
  );
}

export function formatMillinats(nats: number): string {
  return (nats * 1000).toFixed(1);
}

export function renderPickFactors(pick: ratings.MatchPickBreakdown): util.Child {
  return (
    <>
      <tt className='c-info'>Info {formatMillinats(pick.info)}</tt>{' × '}
      <tt className='c-focus'>Focus {pick.focus.toFixed(2)}</tt>{' × '}
      <tt className='c-rep'>Repeat {pick.repeat.toFixed(2)}</tt>{' × '}
      <tt className='c-age'>Aging {pick.aging.toFixed(2)}</tt>{' × '}
      <tt className='c-res'>Res {pick.residency.toFixed(2)}</tt>
      {' = '}
      <strong><tt>{formatMillinats(pick.score)}</tt></strong>
    </>
  );
}

export function renderPickReason(pick: ratings.MatchPickBreakdown): util.Child {
  return (
    <div className='live-pick-reason'>
      <span>{renderPickFactors(pick)}</span>
    </div>
  );
}

export const PICK_REASON_CLIENT_FN = [
  'function renderPickReasonHtml(pick) {',
  '  if (!pick || typeof pick.score !== "number") return "";',
  '  return "<div class=\\"live-pick-reason\\"><span>" +',
  '    "<tt class=\\"c-info\\">Info " + (pick.info * 1000).toFixed(1) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-focus\\">Focus " + pick.focus.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-rep\\">Repeat " + pick.repeat.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-age\\">Aging " + pick.aging.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-res\\">Res " + pick.residency.toFixed(2) + "</tt> = " +',
  '    "<strong><tt>" + (pick.score * 1000).toFixed(1) + "</tt></strong>" +',
  '    "</span></div>";',
  '}',
].join('\n');

function renderFormulaBox(includeAging: boolean): util.Child {
  return (
    <details className='mm-formula-box'>
      <summary className='mm-formula-summary'>
        <span className='mm-formula-arrow' aria-hidden='true'>{'\u25b8'}</span>
        <span className='mm-formula'>
          {util.raw(MATH.lhs)}{' '}
          <span
            className='mm-term c-info'
            data-hl='info'
            title='Expected Shannon information gain (millinats)'
          >
            {util.raw(MATH.info)}
          </span>{' '}
          {util.raw(MATH.times)}{' '}
          <span
            className='mm-term c-focus'
            data-hl='focus'
            title='Top-of-ladder focus (α = 0.45)'
          >
            {util.raw(MATH.focus)}
          </span>{' '}
          {util.raw(MATH.times)}{' '}
          <span
            className='mm-term c-rep'
            data-hl='rep'
            title='Pairwise repeat damper'
          >
            {util.raw(MATH.repeat)}
          </span>
          <span className={includeAging ? 'mm-aging-term' : 'mm-aging-term hide'}>
            {' '}{util.raw(MATH.times)}{' '}
            <span
              className='mm-term c-age'
              data-hl='age'
              title='Cross-ladder aging (forced at wait ≥ 4K)'
            >
              {util.raw(MATH.aging)}
            </span>
          </span>{' '}
          {util.raw(MATH.times)}{' '}
          <span
            className='mm-term c-res'
            data-hl='res'
            title='Runner SSD residency (1.15 / 1.05 / 1.00)'
          >
            {util.raw(MATH.res)}
          </span>
        </span>
      </summary>
      <ul className='mm-def-list'>
        <li>
          <strong className='c-info'>Info:</strong> {util.raw(MATH.varDiff)} from Davidson MAP
          Laplace covariance (displayed in millinats, ×1000)
        </li>
        <li>
          <strong className='c-focus'>Top-of-ladder focus:</strong> {util.raw(MATH.wi)} with{' '}
          {util.raw(MATH.qi)} (α = 0.45)
        </li>
        <li>
          <strong className='c-rep'>Repeat:</strong> pairwise damper over prior head-to-head
          matches <code>m<sub>ij</sub></code>
        </li>
        <li className={includeAging ? 'mm-aging-def' : 'mm-aging-def hide'}>
          <strong className='c-age'>Aging:</strong> linear wait boost across active ladders;
          forced at <code>wait ≥ 4K</code>
        </li>
        <li>
          <strong className='c-res'>Res:</strong> runner SSD residency bonus (
          <code>1.15×</code> both hot, <code>1.05×</code> one hot, <code>1.00×</code> cold)
        </li>
      </ul>
      <p className='mm-def-note'>
        <strong>Outcome projection:</strong> <code>E</code> updates expected Fisher variance
        (fixed ratings); <code>W</code> (2–0 P1), <code>T</code> (1–1), and <code>L</code>{' '}
        (0–2 P2) re-solve Davidson MAP ratings and re-project downstream matchups.
      </p>
    </details>
  );
}

interface SerializedLadderPayload {
  id: string;
  name: string;
  lastMatchNumber: number;
  anchorIndex: number;
  settling?: boolean;
  agents: Array<{
    name: string;
    version: string;
    href?: string;
    hot: boolean;
    playable: boolean;
    settled?: boolean;
  }>;
  pairs: ratings.PairMatchCounts[];
}

interface ClientPayload {
  page: 'battles' | 'ladder';
  initialScope: string;
  globalMatchCount: number;
  exploit: number;
  agingRate: number;
  maxWaitCycles: number;
  hasResidency: boolean;
  ladders: SerializedLadderPayload[];
}

function serializeLadder(l: arena.MatchmakingLadderSummary): SerializedLadderPayload {
  const settling = l.status === 'settling';
  return {
    id: l.id,
    name: l.name,
    lastMatchNumber: l.aging.lastMatchNumber,
    anchorIndex: l.anchorIndex,
    ...(settling ? {settling: true} : {}),
    agents: l.agents.map(a => ({
      name: a.name,
      version: a.version,
      ...(a.href ? {href: a.href} : {}),
      hot: a.hot,
      playable: a.playable,
      ...(settling && a.settled ? {settled: true} : {}),
    })),
    pairs: l.pairs,
  };
}

function renderSsrQueueRows(
  steps: readonly ratings.ProjectedMatchStep[],
  laddersById: ReadonlyMap<string, arena.MatchmakingLadderSummary>,
  showLadderAndAging: boolean
): util.Child {
  const colSpan = showLadderAndAging ? 11 : 9;
  return steps.map((row, idx) => {
    const ladder = laddersById.get(row.ladderId)!;
    const a = ladder.agents[row.agentI];
    const b = ladder.agents[row.agentJ];
    const bd = row.breakdown;
    const diffElo = Math.abs(Math.round(a.elo - b.elo));
    const score = showLadderAndAging ? bd.score : bd.score / Math.max(1e-9, bd.aging);
    return (
      <>
        <tr className='battle-row' data-mm-step={String(idx)} tabIndex={0} aria-expanded='false'>
          <td>
            <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
            {idx === 0 ? <strong>1</strong> : <span className='muted'>{idx + 1}</span>}
          </td>
          {showLadderAndAging && <td><strong>{ladder.name}</strong></td>}
          <td>{renderAgentCell(a)}</td>
          <td>{renderAgentCell(b)}</td>
          <td className='center'>
            <span className='wtl-group' role='group' aria-label={`Outcome for slot ${idx + 1}`}>
              <button
                type='button'
                className='wtl-btn active-e'
                data-wtl-step={String(idx)}
                data-wtl='E'
                title='Expected Fisher'
              >
                E
              </button>
              <button
                type='button'
                className='wtl-btn'
                data-wtl-step={String(idx)}
                data-wtl='W'
                title={`${a.name} 2–0`}
              >
                W
              </button>
              <button
                type='button'
                className='wtl-btn'
                data-wtl-step={String(idx)}
                data-wtl='T'
                title='1–1 split'
              >
                T
              </button>
              <button
                type='button'
                className='wtl-btn'
                data-wtl-step={String(idx)}
                data-wtl='L'
                title={`${b.name} 2–0`}
              >
                L
              </button>
            </span>
          </td>
          <td className='num col-info'>{formatMillinats(bd.info)}</td>
          <td className='num col-focus'>{bd.focus.toFixed(2)}×</td>
          <td className='num col-rep'>{bd.repeat.toFixed(2)}×</td>
          {showLadderAndAging && <td className='num col-age'>{bd.aging.toFixed(2)}×</td>}
          <td className='num col-res'>{bd.residency.toFixed(2)}×</td>
          <td className='num'><strong>{formatMillinats(score)}</strong></td>
        </tr>
        <tr className='battle-detail-row hide' data-mm-detail={String(idx)}>
          <td colSpan={colSpan}>
            <div className='detail-kv'>
              <span><span className='muted'>H2H:</span> <tt>{bd.pairMatches}</tt></span>
              <span><span className='muted'>ΔElo:</span> <tt>{diffElo}</tt></span>
              <span>
                <span className='muted'>SE(Δ):</span> <tt>±{Math.round(bd.seDiffElo)}</tt>
              </span>
              <span><span className='muted'>v(Δ):</span> <tt>{bd.variance.toFixed(3)}</tt></span>
              <span>
                <span className='muted'>Elo:</span>{' '}
                <tt>{Math.round(a.elo)}</tt> vs. <tt>{Math.round(b.elo)}</tt>
              </span>
            </div>
          </td>
        </tr>
      </>
    );
  });
}

function renderQueueTable(
  steps: readonly ratings.ProjectedMatchStep[],
  laddersById: ReadonlyMap<string, arena.MatchmakingLadderSummary>,
  opts: {hasCrossColumns: boolean; showCross: boolean}
): util.Child {
  const {hasCrossColumns, showCross} = opts;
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
                title='Ladder selected for this projected match'
              >
                Ladder
              </th>
            )}
            <th>Player 1</th>
            <th>Player 2</th>
            <th
              className='center'
              title='E: Expected Fisher · W: 2–0 P1 · T: 1–1 · L: 0–2 P2'
            >
              Outcome
            </th>
            <th
              className='num col-info c-info'
              title='Expected Shannon information gain (millinats) from Davidson MAP covariance'
            >
              Info
            </th>
            <th
              className='num col-focus c-focus'
              title='Top-of-ladder focus weight √(w_i w_j) (α = 0.45)'
            >
              Focus
            </th>
            <th
              className='num col-rep c-rep'
              title='Pairwise repeat damper 1 / (1 + 0.15 m_ij)'
            >
              Repeat
            </th>
            {hasCrossColumns && (
              <th
                id='mm-age-th'
                className={`num col-age c-age${showCross ? '' : ' hide'}`}
                title='Cross-ladder aging multiplier 1 + 0.50 × (wait / K)'
              >
                Aging
              </th>
            )}
            <th
              className='num col-res c-res'
              title='Runner SSD residency bonus (1.15× both hot, 1.05× one hot, 1.00× cold)'
            >
              Res
            </th>
            <th className='num' title='Effective matchmaking priority score'>Score</th>
          </tr>
        </thead>
        <tbody id='mm-queue-tbody'>
          {renderSsrQueueRows(steps, laddersById, showCross)}
        </tbody>
      </table>
    </div>
  );
}

function renderDisclosureShell(opts: {
  summary: util.Child;
  includeAging: boolean;
  payload: ClientPayload;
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
          {renderFormulaBox(opts.includeAging)}
          {opts.children}
        </div>
      </details>
      <script type='application/json' id='mm-data'>{util.raw(util.safeJson(opts.payload))}</script>
      <script>{util.raw(CLIENT_SCRIPT)}</script>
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
  const slotCounts = new Map<db.LadderSlot, number>();
  for (const l of playable) slotCounts.set(l.slot, (slotCounts.get(l.slot) ?? 0) + 1);
  const labelFor = (l: arena.MatchmakingLadderSummary): string =>
    (slotCounts.get(l.slot) ?? 0) > 1 && l.status === 'settling'
      ? `${l.name} (settling)`
      : l.name;

  const sortedSummaries = playable.slice().sort((a, b) => {
    const sa = a.aging.starved ? 1 : 0;
    const sb = b.aging.starved ? 1 : 0;
    if (sa !== sb) return sb - sa;
    return (b.topPair?.breakdown.score ?? 0) - (a.topPair?.breakdown.score ?? 0);
  });

  const scopedLadder = matchedLadder;
  const steps = ratings.projectExpectedMatchQueue(
    showCross ? playable.map(l => l.matchState!) : [scopedLadder!.matchState!],
    snapshot.globalMatchCount,
    QUEUE_STEPS,
    snapshot.exploit,
    snapshot.agingRate,
    snapshot.maxWaitCycles
  );

  const firstStep = steps[0];
  const firstLadder = firstStep ? laddersById.get(firstStep.ladderId) : undefined;
  const summaryNode: util.Child = firstStep && firstLadder ? (
    <>
      {'Next: '}
      {showCross && <><strong>{firstLadder.name}</strong>{' — '}</>}
      {renderMatchupInline(
        firstLadder.agents[firstStep.agentI],
        firstLadder.agents[firstStep.agentJ]
      )}
    </>
  ) : undefined;

  const payload: ClientPayload = {
    page: 'battles',
    initialScope: scope,
    globalMatchCount: snapshot.globalMatchCount,
    exploit: snapshot.exploit,
    agingRate: snapshot.agingRate,
    maxWaitCycles: snapshot.maxWaitCycles,
    hasResidency: snapshot.hasResidency,
    ladders: playable.map(serializeLadder),
  };

  return renderDisclosureShell({
    summary: summaryNode,
    includeAging: showCross,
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
                      <label htmlFor={`mms-${l.id}`}>{labelFor(l)}</label>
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
                  <th title='Active or settling ladder'>Ladder</th>
                  <th className='num' title='Eligible active entrants competing on this ladder'>
                    Active
                  </th>
                  <th
                    className='num'
                    title={
                      'Global matches since this ladder last played / starvation limit (4K); ' +
                      'forced next at 4K'
                    }
                  >
                    Wait
                  </th>
                  <th
                    className='num col-age c-age'
                    title='Cross-ladder aging multiplier: 1 + 0.50 × (wait / K)'
                  >
                    Aging
                  </th>
                  <th title='Highest-scoring next matchup on this ladder'>Top Candidate</th>
                  <th
                    className='num'
                    title={
                      'Top candidate effective priority score ' +
                      '(Info × Focus × Repeat × Aging × Res)'
                    }
                  >
                    Score
                  </th>
                </tr>
              </thead>
              <tbody id='mm-cross-tbody'>
                {sortedSummaries.map((l, idx) => {
                  const pct = l.aging.maxWait > 0
                    ? Math.min(100, Math.round((l.aging.wait / l.aging.maxWait) * 100))
                    : 0;
                  const fillCls =
                    l.aging.starved || pct >= 80 ? 'danger' : pct >= 50 ? 'warn' : 'ok';
                  const tp = l.topPair;
                  return (
                    <tr>
                      <td>{idx === 0 ? <strong>{labelFor(l)}</strong> : labelFor(l)}</td>
                      <td className='num'>{l.activeCount}</td>
                      <td className='num'>
                        <span className='mini-bar-wrap'>
                          <span className='mini-bar'>
                            <span
                              className={`mini-bar-fill ${fillCls}`}
                              style={`width:${pct}%`}
                            />
                          </span>
                          <tt>{l.aging.wait}/{l.aging.maxWait}</tt>
                        </span>
                      </td>
                      <td className='num col-age'>{l.aging.multiplier.toFixed(2)}×</td>
                      <td>
                        {tp
                          ? renderMatchupInline(l.agents[tp.agentI], l.agents[tp.agentJ])
                          : <span className='muted'>—</span>}
                      </td>
                      <td className='num'>
                        {tp
                          ? (idx === 0
                            ? <strong>{formatMillinats(tp.breakdown.score)}</strong>
                            : formatMillinats(tp.breakdown.score))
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
          {showCross ? 'Queue' : `${scopedLadder!.name} Queue`}
        </div>
        {renderQueueTable(steps, laddersById, {hasCrossColumns: true, showCross})}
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
    [ladder.matchState],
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
    (a, b) =>
      (ladder.agents[b].elo - 1.96 * ladder.agents[b].se) -
      (ladder.agents[a].elo - 1.96 * ladder.agents[a].se)
  );

  const firstStep = queueSteps[0];
  const summaryNode: util.Child = firstStep ? (
    <>
      {'Next: '}
      {renderMatchupInline(ladder.agents[firstStep.agentI], ladder.agents[firstStep.agentJ])}
    </>
  ) : undefined;

  const payload: ClientPayload = {
    page: 'ladder',
    initialScope: ladder.id,
    globalMatchCount: snapshot.globalMatchCount,
    exploit: snapshot.exploit,
    agingRate: snapshot.agingRate,
    maxWaitCycles: snapshot.maxWaitCycles,
    hasResidency: snapshot.hasResidency,
    ladders: [serializeLadder(ladder)],
  };

  return renderDisclosureShell({
    summary: summaryNode,
    includeAging: false,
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
          {renderQueueTable(queueSteps, laddersById, {hasCrossColumns: false, showCross: false})}
        </div>
        <div id='mm-pane-entrants' className='hide'>
          <util.PaginatedTable
            className='mm-table'
            tbodyId='mm-entrants-tbody'
            head={
              <tr>
                <th>Agent</th>
                <th className='num' title='Current Davidson MAP Elo and 95% confidence interval'>
                  Elo
                </th>
                <th className='num' title='Completed matches on this ladder'>Matches</th>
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
                  Focus
                </th>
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
                      `this ladder (share of ${ENTRANT_ROLLOUT_STEPS * 2} player slots)`
                  }
                >
                  Next {ENTRANT_ROLLOUT_STEPS}
                </th>
              </tr>
            }
            pager={{
              id: 'mm-entrants-pager',
              label: 'Entrants pagination',
              total: playableIndices.length,
              singular: 'entrant',
              plural: 'entrants',
            }}
          >
            {playableIndices.map((i, idx) => {
              const a = ladder.agents[i];
              const nextSlot = firstSeen[i];
              const added = addedCounts[i];
              const sharePct = Math.round((added / (ENTRANT_ROLLOUT_STEPS * 2)) * 100);
              const pctWidth = Math.round((added / maxAdded) * 100);
              return (
                <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
                  <td>{renderAgentCell(a)}</td>
                  <td className='num'>
                    {Math.round(a.elo)}{' '}
                    <span className='muted'>±{Math.round(1.96 * a.se)}</span>
                  </td>
                  <td className='num'>{a.matches}</td>
                  <td className='num'>
                    #{ladder.evaluation!.rank[i] + 1} / #{ladder.evaluation!.ucbRank[i] + 1}
                  </td>
                  <td className='num col-focus'>
                    {ladder.evaluation!.topWeight[i].toFixed(2)}×
                  </td>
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
                      <tt>+{added}</tt> <span className='muted'>({sharePct}%)</span>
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
                  title='Expected Davidson Fisher information per match at Δ_ij'
                >
                  v(Δ)
                </th>
                <th
                  className='num col-info c-info'
                  title='Expected Shannon information gain (millinats) from Davidson MAP covariance'
                >
                  Info
                </th>
                <th
                  className='num col-focus c-focus'
                  title='Top-of-ladder focus weight √(w_i w_j) (α = 0.45)'
                >
                  Focus
                </th>
                <th
                  className='num col-rep c-rep'
                  title='Pairwise repeat damper 1 / (1 + 0.15 m_ij)'
                >
                  Repeat
                </th>
                <th
                  className='num col-res c-res'
                  title='Runner SSD residency bonus (1.15× both hot, 1.05× one hot, 1.00× cold)'
                >
                  Res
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
              const diffElo = Math.abs(Math.round(a.elo - b.elo));
              return (
                <tr className={p.guarded ? 'secondary' : undefined}>
                  <td className='muted'>{p.guarded ? '—' : idx + 1}</td>
                  <td>
                    {renderMatchupInline(a, b)}
                    {p.guarded ? (
                      <>
                        {' '}
                        <span
                          className='warn'
                          title={
                            p.guardReason === 'settled'
                              ? 'Both entrants are already settled while this ladder is settling'
                              : 'Two 0-match newcomers are not paired while played entrants exist'
                          }
                        >
                          {p.guardReason === 'settled' ? 'settled' : '0m'}
                        </span>
                      </>
                    ) : undefined}
                  </td>
                  <td className='num'>{p.pairMatches}</td>
                  <td className='num'>{diffElo}</td>
                  <td className='num'>±{Math.round(p.seDiffElo)}</td>
                  <td className='num'>{p.variance.toFixed(2)}</td>
                  <td className='num col-info'>{formatMillinats(p.info)}</td>
                  <td className='num col-focus'>{p.focus.toFixed(2)}×</td>
                  <td className='num col-rep'>{p.repeat.toFixed(2)}×</td>
                  <td className='num col-res'>{p.residency.toFixed(2)}×</td>
                  <td className='num'>
                    {p.guarded
                      ? <span className='muted'>—</span>
                      : <strong>{formatMillinats(p.score)}</strong>}
                  </td>
                </tr>
              );
            })}
          </util.PaginatedTable>
        </div>
      </>
    ),
  });
}

const CLIENT_SCRIPT = `
(function() {
  const dataEl = document.getElementById('mm-data');
  if (!dataEl) return;
  let DATA;
  try { DATA = JSON.parse(dataEl.textContent || '{}'); } catch (e) { return; }
  if (!DATA || !Array.isArray(DATA.ladders) || DATA.ladders.length === 0) return;

  const ELO_SCALE = 400 / Math.LN10;
  const PRIOR_SIGMA = 350 / ELO_SCALE;
  const PRIOR_PREC = 1 / (PRIOR_SIGMA * PRIOR_SIGMA);
  const STEPS = ${QUEUE_STEPS};

  const details = document.getElementById('matchmaking-details');
  if (details && (location.hash === '#matchmaking' || location.hash === '#queue')) {
    details.open = true;
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtAgent(a, bold) {
    const label = bold ? '<strong>' + esc(a.name) + '</strong>' : esc(a.name);
    const nameHtml = a.href
      ? '<a href="' + esc(a.href) + '" class="subtle">' + label + '</a>'
      : label;
    return nameHtml + ' <code class="muted">' + esc(a.version) + '</code>';
  }

  function fmtMatchup(a, b) {
    return fmtAgent(a, false) + ' <span class="muted">vs.</span> ' + fmtAgent(b, false);
  }

  function fmtDelta(pre, post) {
    const d = post - pre;
    if (d === 0) return '';
    return d > 0
      ? ' <span class="elo-delta yes">+' + d + '</span>'
      : ' <span class="elo-delta no">' + d + '</span>';
  }

  function davidsonMoments(delta, nu0, nu1) {
    const e1 = Math.exp(delta), em1 = 1 / e1;
    const eh = Math.exp(0.5 * delta), emh = 1 / eh;
    const Z = e1 + nu1 * eh + nu0 + nu1 * emh + em1;
    const p1 = e1 / Z, pm1 = em1 / Z, ph = (nu1 * eh) / Z, pmh = (nu1 * emh) / Z;
    const mu = (p1 - pm1) + 0.5 * (ph - pmh);
    const v = (p1 + pm1) + 0.25 * (ph + pmh) - mu * mu;
    return {logZ: Math.log(Z), mu: mu, v: v};
  }

  function cholesky(A, M, L) {
    L.fill(0);
    for (let i = 0; i < M; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = A[i * M + j];
        for (let k = 0; k < j; k++) sum -= L[i * M + k] * L[j * M + k];
        L[i * M + j] = i === j ? Math.sqrt(Math.max(sum, 1e-12)) : sum / L[j * M + j];
      }
    }
  }

  function solveChol(L, b, M, out, scr) {
    for (let i = 0; i < M; i++) {
      let sum = b[i];
      for (let k = 0; k < i; k++) sum -= L[i * M + k] * scr[k];
      scr[i] = sum / L[i * M + i];
    }
    for (let i = M - 1; i >= 0; i--) {
      let sum = scr[i];
      for (let k = i + 1; k < M; k++) sum -= L[k * M + i] * out[k];
      out[i] = sum / L[i * M + i];
    }
  }

  function invertSPD(A, M) {
    const L = new Float64Array(M * M);
    cholesky(A, M, L);
    const Linv = new Float64Array(M * M);
    for (let i = 0; i < M; i++) {
      Linv[i * M + i] = 1 / L[i * M + i];
      for (let j = 0; j < i; j++) {
        let sum = 0;
        for (let k = j; k < i; k++) sum -= L[i * M + k] * Linv[k * M + j];
        Linv[i * M + j] = sum / L[i * M + i];
      }
    }
    const inv = new Float64Array(M * M);
    for (let i = 0; i < M; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = 0;
        for (let k = i; k < M; k++) sum += Linv[k * M + i] * Linv[k * M + j];
        inv[i * M + j] = sum;
        inv[j * M + i] = sum;
      }
    }
    return inv;
  }

  function effEloStd(cov, deg, M) {
    const out = new Float64Array(M);
    let D = 0, S2 = 0;
    for (let i = 0; i < M; i++) { D += deg[i]; S2 += deg[i] * deg[i]; }
    const Sw = new Float64Array(M);
    let wSw = 0;
    if (D > 0) {
      const invD = 1 / D;
      for (let i = 0; i < M; i++) {
        let sum = 0;
        for (let k = 0; k < M; k++) if (deg[k] > 0) sum += cov[i * M + k] * (deg[k] * invD);
        Sw[i] = sum;
        if (deg[i] > 0) wSw += (deg[i] * invD) * sum;
      }
    }
    for (let i = 0; i < M; i++) {
      const d = deg[i], rem = D - d;
      if (d > 0 && rem > 0) {
        const quad = cov[i * M + i] - 2 * Sw[i] + wSw;
        const denom = rem * rem + Math.max(0, S2 - d * d);
        out[i] = ELO_SCALE * Math.sqrt(Math.max(0, (D * D * quad) / denom));
      } else {
        out[i] = ELO_SCALE * Math.sqrt(Math.max(0, cov[i * M + i]));
      }
    }
    return out;
  }

  function gaugeShift(playedCount) {
    if (playedCount <= 0) return 0;
    return (1e6 / (playedCount * playedCount)) /
      (PRIOR_PREC * (PRIOR_PREC + 1e6 / playedCount));
  }

  function applyGaugePin(unpinnedCov, dstCov, M, hasPlayed, playedCount) {
    dstCov.set(unpinnedCov);
    const shift = gaugeShift(playedCount);
    if (shift === 0) return;
    for (let i = 0; i < M; i++) {
      if (!hasPlayed[i]) continue;
      const row = i * M;
      for (let j = i; j < M; j++) {
        if (!hasPlayed[j]) continue;
        const v = dstCov[row + j] - shift;
        dstCov[row + j] = v;
        dstCov[j * M + i] = v;
      }
    }
  }

  function applyExpectedFisherUpdate(solved, M, i, j, w) {
    const cov = solved.unpinnedCov;
    const u = new Float64Array(M);
    for (let k = 0; k < M; k++) u[k] = cov[k * M + i] - cov[k * M + j];
    const d = Math.max(1e-12, u[i] - u[j]);
    const scale = w / (1 + w * d);
    for (let r = 0; r < M; r++) {
      const ur = scale * u[r];
      const row = r * M;
      for (let c = r; c < M; c++) {
        const next = cov[row + c] - ur * u[c];
        cov[row + c] = next;
        cov[c * M + r] = next;
      }
    }
    if (!solved.hasPlayed[i]) { solved.hasPlayed[i] = 1; solved.playedCount += 1; }
    if (!solved.hasPlayed[j]) { solved.hasPlayed[j] = 1; solved.playedCount += 1; }
    solved.deg[i] += w;
    solved.deg[j] += w;
    applyGaugePin(cov, solved.cov, M, solved.hasPlayed, solved.playedCount);
    const eloStd = effEloStd(solved.cov, solved.deg, M);
    for (let k = 0; k < M; k++) solved.sigma[k] = eloStd[k] / ELO_SCALE;
  }

  function solveLadder(M, pairCounts, expectedEdges, anchorIdx, warmTheta) {
    let sweeps = 0, half = 0, splits = 0;
    const active = [];
    for (let idx = 0; idx < pairCounts.length; idx++) {
      const p = pairCounts[idx];
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n === 0) continue;
      sweeps += p.ww + p.ll;
      half += p.wt + p.tl;
      splits += p.split;
      active.push({i: p.i, j: p.j, n: n, y: p.ww + 0.5 * p.wt - 0.5 * p.tl - p.ll});
    }
    const nu0 = Math.max(2.0, (2 * (splits + 1)) / (sweeps + 1));
    const nu1 = half / (sweeps + 1);
    const theta = warmTheta && warmTheta.length === M
      ? new Float64Array(warmTheta)
      : new Float64Array(M);
    if (warmTheta && M > 0) {
      let mean = 0;
      for (let i = 0; i < M; i++) mean += theta[i];
      mean /= M;
      for (let i = 0; i < M; i++) theta[i] -= mean;
    }
    const grad = new Float64Array(M);
    const H = new Float64Array(M * M);
    const L = new Float64Array(M * M);
    const step = new Float64Array(M);
    const scr = new Float64Array(M);
    const cand = new Float64Array(M);

    function evalObj(x) {
      let val = 0;
      for (let i = 0; i < M; i++) val -= 0.5 * PRIOR_PREC * x[i] * x[i];
      for (let k = 0; k < active.length; k++) {
        const p = active[k];
        val += p.y * (x[p.i] - x[p.j]) - p.n * davidsonMoments(x[p.i] - x[p.j], nu0, nu1).logZ;
      }
      return val;
    }

    for (let iter = 0; iter < 25; iter++) {
      H.fill(0);
      let obj = 0;
      for (let i = 0; i < M; i++) {
        grad[i] = -PRIOR_PREC * theta[i];
        H[i * M + i] = PRIOR_PREC;
        obj -= 0.5 * PRIOR_PREC * theta[i] * theta[i];
      }
      for (let k = 0; k < active.length; k++) {
        const p = active[k];
        const m = davidsonMoments(theta[p.i] - theta[p.j], nu0, nu1);
        obj += p.y * (theta[p.i] - theta[p.j]) - p.n * m.logZ;
        const g = p.y - p.n * m.mu, w = p.n * m.v;
        grad[p.i] += g; grad[p.j] -= g;
        H[p.i * M + p.i] += w; H[p.j * M + p.j] += w;
        H[p.i * M + p.j] -= w; H[p.j * M + p.i] -= w;
      }
      let maxG = 0;
      for (let i = 0; i < M; i++) maxG = Math.max(maxG, Math.abs(grad[i]));
      if (maxG < 1e-12) break;
      cholesky(H, M, L);
      solveChol(L, grad, M, step, scr);
      let alpha = 1.0;
      while (alpha > 1e-6) {
        for (let i = 0; i < M; i++) cand[i] = theta[i] + alpha * step[i];
        if (evalObj(cand) >= obj - 1e-12) break;
        alpha *= 0.5;
      }
      let maxS = 0;
      for (let i = 0; i < M; i++) {
        const d = alpha * step[i];
        theta[i] += d;
        maxS = Math.max(maxS, Math.abs(d));
      }
      if (maxS < 1e-12) break;
    }

    const rawTheta = new Float64Array(theta);
    const H0 = new Float64Array(M * M);
    const actualPlayed = new Uint8Array(M);
    const hasPlayed = new Uint8Array(M);
    const deg = new Float64Array(M);
    for (let i = 0; i < M; i++) H0[i * M + i] = PRIOR_PREC;
    for (let k = 0; k < active.length; k++) {
      const p = active[k];
      const w = p.n * davidsonMoments(theta[p.i] - theta[p.j], nu0, nu1).v;
      H0[p.i * M + p.i] += w; H0[p.j * M + p.j] += w;
      H0[p.i * M + p.j] -= w; H0[p.j * M + p.i] -= w;
      actualPlayed[p.i] = 1; actualPlayed[p.j] = 1;
      hasPlayed[p.i] = 1; hasPlayed[p.j] = 1;
      deg[p.i] += w; deg[p.j] += w;
    }
    const offset = anchorIdx >= 0 && anchorIdx < M ? theta[anchorIdx] : 0;
    for (let i = 0; i < M; i++) {
      theta[i] = actualPlayed[i] ? theta[i] - offset : 0;
    }
    for (let k = 0; k < expectedEdges.length; k++) {
      const e = expectedEdges[k];
      const w = davidsonMoments(theta[e.i] - theta[e.j], nu0, nu1).v;
      H0[e.i * M + e.i] += w; H0[e.j * M + e.j] += w;
      H0[e.i * M + e.j] -= w; H0[e.j * M + e.i] -= w;
      hasPlayed[e.i] = 1; hasPlayed[e.j] = 1;
      deg[e.i] += w; deg[e.j] += w;
    }
    let playedCount = 0;
    for (let i = 0; i < M; i++) playedCount += hasPlayed[i];
    const unpinnedCov = invertSPD(H0, M);
    const cov = new Float64Array(M * M);
    applyGaugePin(unpinnedCov, cov, M, hasPlayed, playedCount);
    const eloStd = effEloStd(cov, deg, M);
    const elo = new Float64Array(M);
    const sigma = new Float64Array(M);
    for (let i = 0; i < M; i++) {
      elo[i] = 1500 + ELO_SCALE * theta[i];
      sigma[i] = eloStd[i] / ELO_SCALE;
    }
    return {
      theta: theta, rawTheta: rawTheta, elo: elo, sigma: sigma,
      cov: cov, unpinnedCov: unpinnedCov, hasPlayed: hasPlayed, playedCount: playedCount,
      deg: deg, nu0: nu0, nu1: nu1,
    };
  }

  function tallyMatches(M, pairCounts) {
    const am = new Int32Array(M);
    const pm = new Int32Array(M * M);
    for (let k = 0; k < pairCounts.length; k++) {
      const p = pairCounts[k];
      const c = p.ww + p.wt + p.split + p.tl + p.ll;
      am[p.i] += c; am[p.j] += c;
      pm[p.i * M + p.j] += c; pm[p.j * M + p.i] += c;
    }
    return {am: am, pm: pm};
  }

  function scoreLadderPairs(ladder, solved, am, pm, settled, all) {
    const agents = ladder.agents;
    const M = agents.length;
    const act = [];
    for (let i = 0; i < M; i++) if (agents[i].playable) act.push(i);
    const k = act.length;
    const byTheta = act.slice().sort(function(a, b) { return solved.theta[b] - solved.theta[a]; });
    const byUCB = act.slice().sort(function(a, b) {
      return (solved.theta[b] + 1.5 * solved.sigma[b]) -
        (solved.theta[a] + 1.5 * solved.sigma[a]);
    });
    const rank = new Int32Array(M), ucbRank = new Int32Array(M);
    for (let r = 0; r < k; r++) { rank[byTheta[r]] = r; ucbRank[byUCB[r]] = r; }
    const span = Math.max(12, k - 1);
    const topW = new Float64Array(M);
    let hasPlayed = false;
    for (let idx = 0; idx < k; idx++) {
      const i = act[idx];
      if (am[i] > 0) hasPlayed = true;
      const q = Math.min(rank[i], ucbRank[i]) / span;
      topW[i] = (1 - DATA.exploit) + DATA.exploit * 4.0 * Math.exp(-3.5 * q);
    }
    let best = null;
    const list = all ? [] : null;
    for (let a = 0; a < k; a++) {
      const i = act[a];
      for (let b = a + 1; b < k; b++) {
        const j = act[b];
        const newcomerGuard = hasPlayed && am[i] === 0 && am[j] === 0;
        const settledGuard = Boolean(ladder.settling && settled && settled[i] && settled[j]);
        const guardReason = newcomerGuard ? 'newcomer' : (settledGuard ? 'settled' : null);
        const guarded = guardReason !== null;
        if (!all && guarded) continue;
        const mij = pm[i * M + j];
        const diff = solved.theta[i] - solved.theta[j];
        const varDiff = Math.max(
          1e-12,
          solved.cov[i * M + i] + solved.cov[j * M + j] - 2 * solved.cov[i * M + j]
        );
        const v = davidsonMoments(diff, solved.nu0, solved.nu1).v;
        const info = 0.5 * Math.log(1 + v * varDiff);
        const focus = Math.sqrt(topW[i] * topW[j]);
        const rep = 1 / (1 + 0.15 * mij);
        const res = DATA.hasResidency
          ? (agents[i].hot && agents[j].hot ? 1.15 : (agents[i].hot || agents[j].hot ? 1.05 : 1.00))
          : 1.00;
        const score = guarded ? 0 : info * focus * rep * res;
        if (all) {
          list.push({
            a: i, b: j, mij: mij, guarded: guarded, guardReason: guardReason,
            diffElo: Math.abs(Math.round(solved.elo[i] - solved.elo[j])),
            seDiffElo: Math.round(ELO_SCALE * Math.sqrt(varDiff)),
            v: v, info: info, focus: focus, rep: rep, res: res, score: score,
          });
        } else if (!best || score > best.score) {
          best = {
            a: i, b: j, mij: mij,
            diffElo: Math.abs(Math.round(solved.elo[i] - solved.elo[j])),
            seDiffElo: Math.round(ELO_SCALE * Math.sqrt(varDiff)),
            v: v, info: info, focus: focus, rep: rep, res: res, score: score,
          };
        }
      }
    }
    if (all) {
      list.sort(function(x, y) {
        const gx = x.guarded ? 1 : 0, gy = y.guarded ? 1 : 0;
        return gx !== gy ? gx - gy : y.score - x.score;
      });
      return list;
    }
    return best;
  }

  function initSettledFlags(ladder) {
    if (!ladder.settling) return null;
    const flags = new Uint8Array(ladder.agents.length);
    for (let i = 0; i < ladder.agents.length; i++) {
      if (ladder.agents[i].settled) flags[i] = 1;
    }
    return flags;
  }

  function pickTopPair(ladder, solved, am, pm, settled) {
    return scoreLadderPairs(ladder, solved, am, pm, settled, false);
  }

  function addOutcome(pairCounts, i, j, mode) {
    const low = Math.min(i, j), high = Math.max(i, j), flipped = i > j;
    let row = null;
    for (let k = 0; k < pairCounts.length; k++) {
      if (pairCounts[k].i === low && pairCounts[k].j === high) { row = pairCounts[k]; break; }
    }
    if (!row) {
      row = {i: low, j: high, ww: 0, wt: 0, split: 0, tl: 0, ll: 0};
      pairCounts.push(row);
    }
    if (mode === 'T') row.split += 1;
    else if ((mode === 'W' && !flipped) || (mode === 'L' && flipped)) row.ww += 1;
    else row.ll += 1;
  }

  let scope = DATA.initialScope;
  const overrides = Array(STEPS).fill('E');
  const expanded = new Set();

  function runProjection(targetScope) {
    const list = targetScope === 'all'
      ? DATA.ladders
      : DATA.ladders.filter(function(l) { return l.id === targetScope; });
    const K = list.length;
    const sims = list.map(function(l) {
      const M = l.agents.length;
      const pairCounts = l.pairs.map(function(p) { return Object.assign({}, p); });
      const solved = solveLadder(M, pairCounts, [], l.anchorIndex);
      const t = tallyMatches(M, pairCounts);
      const settled = initSettledFlags(l);
      return {
        spec: l,
        M: M,
        pairCounts: pairCounts,
        expected: [],
        lastMatchNumber: l.lastMatchNumber,
        solved: solved,
        am: t.am,
        pm: t.pm,
        settled: settled,
        top: pickTopPair(l, solved, t.am, t.pm, settled),
      };
    });
    let seq = DATA.globalMatchCount;
    const schedule = [];
    let overrideCount = 0;

    for (let s = 0; s < STEPS; s++) {
      const eligible = sims.filter(function(sl) { return sl.top !== null; });
      const K = eligible.length;
      if (K === 0) break;
      const maxWait = DATA.maxWaitCycles * K;
      const starved = eligible.filter(function(sl) { return seq - sl.lastMatchNumber >= maxWait; });
      const pool = starved.length > 0 ? starved : eligible;
      let best = null;
      for (let idx = 0; idx < pool.length; idx++) {
        const sl = pool[idx];
        const top = sl.top;
        if (!top) continue;
        const wait = Math.max(0, seq - sl.lastMatchNumber);
        const aging = targetScope === 'all' ? 1 + DATA.agingRate * (wait / K) : 1.0;
        const eff = top.score * aging;
        if (!best || eff > best.eff) {
          best = {sl: sl, pick: top, aging: aging, eff: eff};
        }
      }
      if (!best) break;
      const sl = best.sl;
      const i = best.pick.a, j = best.pick.b;
      const mode = overrides[s];
      const preA = Math.round(sl.solved.elo[i]);
      const preB = Math.round(sl.solved.elo[j]);
      let postA = preA, postB = preB;

      sl.am[i] += 1; sl.am[j] += 1;
      sl.pm[i * sl.M + j] += 1; sl.pm[j * sl.M + i] += 1;
      seq += 1;
      sl.lastMatchNumber = seq;

      if (mode === 'E') {
        sl.expected.push({i: i, j: j});
        if (s + 1 < STEPS) applyExpectedFisherUpdate(sl.solved, sl.M, i, j, best.pick.v);
      } else {
        overrideCount += 1;
        addOutcome(sl.pairCounts, i, j, mode);
        sl.solved = solveLadder(
          sl.M, sl.pairCounts, sl.expected, sl.spec.anchorIndex, sl.solved.rawTheta
        );
        postA = Math.round(sl.solved.elo[i]);
        postB = Math.round(sl.solved.elo[j]);
      }
      if (sl.settled) {
        if (
          !sl.settled[i] &&
          sl.am[i] >= ${ratings.SETTLED_MIN_MATCHES} &&
          sl.solved.sigma[i] * ELO_SCALE <= ${ratings.SETTLED_MAX_SE}
        ) sl.settled[i] = 1;
        if (
          !sl.settled[j] &&
          sl.am[j] >= ${ratings.SETTLED_MIN_MATCHES} &&
          sl.solved.sigma[j] * ELO_SCALE <= ${ratings.SETTLED_MAX_SE}
        ) sl.settled[j] = 1;
      }
      if (s + 1 < STEPS) sl.top = pickTopPair(sl.spec, sl.solved, sl.am, sl.pm, sl.settled);

      schedule.push({
        step: s, ladder: sl.spec, pick: best.pick, aging: best.aging, eff: best.eff,
        mode: mode, preA: preA, preB: preB, postA: postA, postB: postB,
        agentA: sl.spec.agents[i],
        agentB: sl.spec.agents[j],
      });
    }
    return {schedule: schedule, overrideCount: overrideCount};
  }

  function renderQueue() {
    const showCross = DATA.page === 'battles' && scope === 'all';
    const res = runProjection(scope);
    const tbody = document.getElementById('mm-queue-tbody');
    if (!tbody) return;
    const colSpan = showCross ? 11 : 9;

    const crossWrap = document.getElementById('mm-cross-wrap');
    const ladderTh = document.getElementById('mm-ladder-th');
    const ageTh = document.getElementById('mm-age-th');
    const heading = document.getElementById('mm-queue-heading');
    if (crossWrap) crossWrap.classList.toggle('hide', !showCross);
    if (ladderTh) ladderTh.classList.toggle('hide', !showCross);
    if (ageTh) ageTh.classList.toggle('hide', !showCross);
    if (heading) {
      const scoped = DATA.ladders.find(function(l) { return l.id === scope; });
      heading.textContent = showCross ? 'Queue' : (scoped ? scoped.name + ' Queue' : 'Queue');
    }
    document.querySelectorAll('.mm-aging-term, .mm-aging-def').forEach(function(el) {
      el.classList.toggle('hide', !showCross);
    });

    lastOverrideCount = res.overrideCount;
    syncResetVisibility();

    const summaryEl = document.getElementById('mm-summary');
    if (summaryEl && res.schedule[0]) {
      const first = res.schedule[0];
      summaryEl.innerHTML = 'Next: ' +
        (showCross ? '<strong>' + esc(first.ladder.name) + '</strong> — ' : '') +
        fmtMatchup(first.agentA, first.agentB);
    }

    tbody.innerHTML = res.schedule.map(function(r) {
      const isExp = expanded.has(r.step);
      const slotHtml = r.step === 0
        ? '<strong>1</strong>'
        : '<span class="muted">' + (r.step + 1) + '</span>';
      const score = showCross ? r.eff : r.pick.score;
      const p1Win = r.mode === 'W', p2Win = r.mode === 'L';
      return '<tr class="battle-row' + (isExp ? ' expanded' : '') +
        '" data-mm-step="' + r.step + '" tabindex="0" aria-expanded="' +
        (isExp ? 'true' : 'false') + '">' +
        '<td><span class="battle-toggle" aria-hidden="true">\\u25b8</span>' + slotHtml + '</td>' +
        (showCross ? '<td><strong>' + esc(r.ladder.name) + '</strong></td>' : '') +
        '<td>' + fmtAgent(r.agentA, p1Win) +
          (r.mode !== 'E' ? fmtDelta(r.preA, r.postA) : '') + '</td>' +
        '<td>' + fmtAgent(r.agentB, p2Win) +
          (r.mode !== 'E' ? fmtDelta(r.preB, r.postB) : '') + '</td>' +
        '<td class="center"><span class="wtl-group" role="group" ' +
          'aria-label="Outcome for slot ' + (r.step + 1) + '">' +
          '<button type="button" class="wtl-btn' + (r.mode === 'E' ? ' active-e' : '') +
            '" data-wtl-step="' + r.step + '" data-wtl="E" title="Expected Fisher">E</button>' +
          '<button type="button" class="wtl-btn' + (r.mode === 'W' ? ' active-w' : '') +
            '" data-wtl-step="' + r.step + '" data-wtl="W" title="' +
            esc(r.agentA.name) + ' 2\\u20130">W</button>' +
          '<button type="button" class="wtl-btn' + (r.mode === 'T' ? ' active-t' : '') +
            '" data-wtl-step="' + r.step + '" data-wtl="T" title="1\\u20131 split">T</button>' +
          '<button type="button" class="wtl-btn' + (r.mode === 'L' ? ' active-l' : '') +
            '" data-wtl-step="' + r.step + '" data-wtl="L" title="' +
            esc(r.agentB.name) + ' 2\\u20130">L</button>' +
        '</span></td>' +
        '<td class="num col-info">' + (r.pick.info * 1000).toFixed(1) + '</td>' +
        '<td class="num col-focus">' + r.pick.focus.toFixed(2) + '\\u00d7</td>' +
        '<td class="num col-rep">' + r.pick.rep.toFixed(2) + '\\u00d7</td>' +
        (showCross ? '<td class="num col-age">' + r.aging.toFixed(2) + '\\u00d7</td>' : '') +
        '<td class="num col-res">' + r.pick.res.toFixed(2) + '\\u00d7</td>' +
        '<td class="num"><strong>' + (score * 1000).toFixed(1) + '</strong></td>' +
        '</tr>' +
        '<tr class="battle-detail-row' + (isExp ? '' : ' hide') + '" data-mm-detail="' +
        r.step + '"><td colspan="' + colSpan + '"><div class="detail-kv">' +
        '<span><span class="muted">H2H:</span> <tt>' + r.pick.mij + '</tt></span>' +
        '<span><span class="muted">\\u0394Elo:</span> <tt>' + r.pick.diffElo + '</tt></span>' +
        '<span><span class="muted">SE(\\u0394):</span> <tt>\\u00b1' + r.pick.seDiffElo +
          '</tt></span>' +
        '<span><span class="muted">v(\\u0394):</span> <tt>' + r.pick.v.toFixed(3) + '</tt></span>' +
        '<span><span class="muted">Elo:</span> <tt>' + r.preA + '</tt> vs. <tt>' +
          r.preB + '</tt>' +
          (r.mode !== 'E'
            ? ' \\u2192 <tt>' + r.postA + '</tt> vs. <tt>' + r.postB + '</tt>'
            : '') + '</span>' +
        '</div></td></tr>';
    }).join('');
  }

  // Event delegation on queue tbody (works for both SSR rows and re-rendered rows)
  const queueTbody = document.getElementById('mm-queue-tbody');
  if (queueTbody) {
    queueTbody.addEventListener('click', function(ev) {
      const t = ev.target;
      if (!t || !t.closest) return;
      const wtlBtn = t.closest('button[data-wtl]');
      if (wtlBtn) {
        ev.stopPropagation();
        const s = Number(wtlBtn.dataset.wtlStep);
        overrides[s] = wtlBtn.dataset.wtl;
        for (let k = s + 1; k < STEPS; k++) overrides[k] = 'E';
        renderQueue();
        return;
      }
      if (t.closest('a, button')) return;
      const tr = t.closest('tr.battle-row[data-mm-step]');
      if (!tr) return;
      const s = Number(tr.dataset.mmStep);
      const det = queueTbody.querySelector('tr[data-mm-detail="' + s + '"]');
      const open = !expanded.has(s);
      if (open) expanded.add(s); else expanded.delete(s);
      tr.classList.toggle('expanded', open);
      tr.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (det) det.classList.toggle('hide', !open);
    });
    queueTbody.addEventListener('keydown', function(ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const t = ev.target;
      if (!t || !t.closest || t.closest('a, button')) return;
      const tr = t.closest('tr.battle-row[data-mm-step]');
      if (!tr) return;
      ev.preventDefault();
      tr.click();
    });
  }

  const resetBtn = document.getElementById('mm-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', function() {
      overrides.fill('E');
      renderQueue();
    });
  }

  document.querySelectorAll('input[name="mmscope"]').forEach(function(r) {
    r.addEventListener('change', function() {
      scope = r.value;
      overrides.fill('E');
      expanded.clear();
      renderQueue();
    });
  });

  let activeTab = 'queue';
  let lastOverrideCount = 0;
  function syncResetVisibility() {
    if (resetBtn) {
      resetBtn.classList.toggle('hide', lastOverrideCount === 0 || activeTab !== 'queue');
    }
  }

  document.querySelectorAll('input[name="mmtab"]').forEach(function(r) {
    r.addEventListener('change', function() {
      activeTab = r.value;
      ['queue', 'entrants', 'pairs'].forEach(function(name) {
        const el = document.getElementById('mm-pane-' + name);
        if (el) el.classList.toggle('hide', name !== r.value);
      });
      syncResetVisibility();
    });
  });

  ${util.UPDATE_TABLE_PAGER_SCRIPT}
  const pairFilter = document.getElementById('mm-pair-filter');
  const pairsTbody = document.getElementById('mm-pairs-tbody');
  const pairsPager = document.getElementById('mm-pairs-pager');
  if (pairsTbody && DATA.ladders[0]) {
    const ladder = DATA.ladders[0];
    const pairPageSize =
      Number(pairsPager && pairsPager.dataset.pageSize) || ${util.TABLE_PAGE_SIZE};
    let allScoredPairs = null;
    let pairsPage = 1;
    function getAllPairs() {
      if (!allScoredPairs) {
        const M = ladder.agents.length;
        const solved = solveLadder(M, ladder.pairs, [], ladder.anchorIndex);
        const t = tallyMatches(M, ladder.pairs);
        allScoredPairs = scoreLadderPairs(
          ladder, solved, t.am, t.pm, initSettledFlags(ladder), true
        );
      }
      return allScoredPairs;
    }
    function applyPairsPage() {
      const pairs = getAllPairs();
      const v = pairFilter ? pairFilter.value : 'all';
      const idxFilter = v === 'all' ? -1 : Number(v);
      const matching = idxFilter < 0
        ? pairs
        : pairs.filter(function(p) { return p.a === idxFilter || p.b === idxFilter; });
      const state = updateTablePager(pairsPager, pairsPage, matching.length, pairPageSize);
      pairsPage = state.page;
      const start = (pairsPage - 1) * pairPageSize;
      pairsTbody.innerHTML = matching.slice(start, start + pairPageSize).map(function(p, k) {
        const rankNum = start + k + 1;
        const a = ladder.agents[p.a], b = ladder.agents[p.b];
        const guardBadge = p.guarded
          ? (p.guardReason === 'settled'
            ? ' <span class="warn" title="Both entrants are already settled while this ladder ' +
              'is settling">settled</span>'
            : ' <span class="warn" title="Two 0-match newcomers are not paired while played ' +
              'entrants exist">0m</span>')
          : '';
        return '<tr' + (p.guarded ? ' class="secondary"' : '') + '>' +
          '<td class="muted">' + (p.guarded ? '\\u2014' : rankNum) + '</td>' +
          '<td>' + fmtMatchup(a, b) + guardBadge + '</td>' +
          '<td class="num">' + p.mij + '</td>' +
          '<td class="num">' + p.diffElo + '</td>' +
          '<td class="num">\\u00b1' + p.seDiffElo + '</td>' +
          '<td class="num">' + p.v.toFixed(2) + '</td>' +
          '<td class="num col-info">' + (p.info * 1000).toFixed(1) + '</td>' +
          '<td class="num col-focus">' + p.focus.toFixed(2) + '\\u00d7</td>' +
          '<td class="num col-rep">' + p.rep.toFixed(2) + '\\u00d7</td>' +
          '<td class="num col-res">' + p.res.toFixed(2) + '\\u00d7</td>' +
          '<td class="num">' + (p.guarded
            ? '<span class="muted">\\u2014</span>'
            : '<strong>' + (p.score * 1000).toFixed(1) + '</strong>') + '</td>' +
          '</tr>';
      }).join('');
    }
    if (pairFilter) {
      pairFilter.addEventListener('change', function() {
        pairsPage = 1;
        applyPairsPage();
      });
    }
    if (pairsPager) {
      const prevBtn = pairsPager.querySelector('[data-pager-prev]');
      const nextBtn = pairsPager.querySelector('[data-pager-next]');
      if (prevBtn) {
        prevBtn.addEventListener('click', function() {
          if (pairsPage > 1) { pairsPage--; applyPairsPage(); }
        });
      }
      if (nextBtn) {
        nextBtn.addEventListener('click', function() {
          pairsPage++;
          applyPairsPage();
        });
      }
    }
  }

  document.querySelectorAll('.mm-term').forEach(function(term) {
    const cls = 'hl-' + term.dataset.hl;
    term.addEventListener('mouseenter', function() {
      document.querySelectorAll('.mm-table').forEach(function(tbl) { tbl.classList.add(cls); });
    });
    term.addEventListener('mouseleave', function() {
      document.querySelectorAll('.mm-table').forEach(function(tbl) { tbl.classList.remove(cls); });
    });
  });
})();
`;
