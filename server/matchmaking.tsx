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

function renderAgentCell(
  agent: Pick<arena.MatchmakingAgentData, 'name' | 'version' | 'href'>,
  bold = false,
  stackMobile = false
): util.Child {
  const label = bold ? <strong>{agent.name}</strong> : agent.name;
  const nameEl = agent.href ? <a href={agent.href} className='subtle'>{label}</a> : label;
  return stackMobile ? (
    <>
      {nameEl}{' '}
      <span className='agent-ver'><code className='muted'>{agent.version}</code></span>
    </>
  ) : (
    <>
      {nameEl}{' '}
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
    <span className='pick-factors'>
      <tt className='c-info' title='Expected Shannon information gain (millinats)'>
        I<span className='pf-full'>nfo</span> {formatMillinats(pick.info)}
      </tt>{' × '}
      <tt className='c-focus' title='Top-of-ladder focus weight'>
        F<span className='pf-full'>ocus</span> {pick.focus.toFixed(2)}
      </tt>{' × '}
      <tt className='c-rep' title='Pairwise repeat damper'>
        R<span className='pf-full'>epeat</span> {pick.repeat.toFixed(2)}
      </tt>{' × '}
      <tt className='c-age' title='Cross-ladder aging multiplier'>
        A<span className='pf-full'>ging</span> {pick.aging.toFixed(2)}
      </tt>{' × '}
      <tt className='c-res' title='Runner SSD cache bonus'>
        C<span className='pf-full'>ache</span> {pick.residency.toFixed(2)}
      </tt>
      {' = '}
      <strong><tt>{formatMillinats(pick.score)}</tt></strong>
    </span>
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
  '  return "<div class=\\"live-pick-reason\\"><span class=\\"pick-factors\\">" +',
  '    "<tt class=\\"c-info\\" title=\\"Expected Shannon information gain (millinats)\\">' +
    'I<span class=\\"pf-full\\">nfo</span> " + (pick.info * 1000).toFixed(1) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-focus\\" title=\\"Top-of-ladder focus weight\\">' +
    'F<span class=\\"pf-full\\">ocus</span> " + pick.focus.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-rep\\" title=\\"Pairwise repeat damper\\">' +
    'R<span class=\\"pf-full\\">epeat</span> " + pick.repeat.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-age\\" title=\\"Cross-ladder aging multiplier\\">' +
    'A<span class=\\"pf-full\\">ging</span> " + pick.aging.toFixed(2) + "</tt> \\u00d7 " +',
  '    "<tt class=\\"c-res\\" title=\\"Runner SSD cache bonus\\">' +
    'C<span class=\\"pf-full\\">ache</span> " + pick.residency.toFixed(2) + "</tt> = " +',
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
          matches <code>m<sub>ij</sub></code>
        </li>
        <li className={includeAging ? 'mm-aging-def' : 'mm-aging-def hide'}>
          <strong className='c-age'>Aging:</strong> linear wait boost across active ladders;
          forced at <code>wait ≥ 4K</code>
        </li>
        <li>
          <strong className='c-res'>Cache:</strong> runner SSD residency bonus (
          <code>1.15×</code> both hot, <code>1.05×</code> one hot, <code>1.00×</code> cold)
        </li>
      </ul>
      <p className='mm-def-note'>
        <strong>Outcome projection:</strong> <code>E</code> updates expected Fisher variance
        (fixed ratings); <code>W</code> (2–0 P1), <code>T</code> (1–1), and <code>L</code>{' '}
        (0–2 P2) re-solve MAP ratings and re-project downstream matchups.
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
    ranked?: boolean;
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
      ...(settling && a.ranked ? {ranked: true} : {}),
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
            <span className='muted'>{idx + 1}</span>
          </td>
          {showLadderAndAging && <td><strong>{ladder.name}</strong></td>}
          <td>{renderAgentCell(a, false, true)}</td>
          <td>{renderAgentCell(b, false, true)}</td>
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
                className={`num col-age c-age${showCross ? '' : ' hide'}`}
                title='Cross-ladder aging multiplier 1 + 0.50 × (wait / K)'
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
                    A<span className='pf-full'>ging</span>
                  </th>
                  <th title='Highest-scoring next matchup on this ladder'>Top Candidate</th>
                  <th
                    className='num'
                    title={
                      'Top candidate effective priority score ' +
                      '(Info × Focus × Repeat × Aging × Cache)'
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
    (a, b) => ladder.agents[b].elo - ladder.agents[a].elo || a - b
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
                <th className='num' title='Current MAP Elo and 95% confidence interval'>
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
                  F<span className='pf-full'>ocus</span>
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
                  <td>{renderAgentCell(a, false, true)}</td>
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
                            p.guardReason === 'ranked'
                              ? 'Both entrants are already ranked while this ladder is settling'
                              : 'Two 0-match newcomers are not paired while played entrants exist'
                          }
                        >
                          {p.guardReason === 'ranked' ? 'ranked' : '0m'}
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
  const PRIOR_TEAM_STD = 1.25;
  const MAX_SIGMA_TAU = 3.0;
  const MAX_TIE_KAPPA = 2.5;
  const SIGMA_TAU_GRID = [0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 3.0];
  const GOLDEN_RATIO = (Math.sqrt(5) - 1) / 2;
  const QUAD_HALF_POINTS = 21;
  const QUAD_Z = new Float64Array(QUAD_HALF_POINTS);
  const QUAD_W = new Float64Array(QUAD_HALF_POINTS);
  (function() {
    let wSum = 0;
    for (let k = 0; k < QUAD_HALF_POINTS; k++) {
      const z = (k * 6) / (QUAD_HALF_POINTS - 1);
      QUAD_Z[k] = z;
      const w = (k === 0 ? 1 : 2) * Math.exp(-0.5 * z * z);
      QUAD_W[k] = w;
      wSum += w;
    }
    for (let k = 0; k < QUAD_HALF_POINTS; k++) QUAD_W[k] /= wSum;
  })();
  const STEPS = ${QUEUE_STEPS};

  const details = document.getElementById('matchmaking-details');
  if (details && (location.hash === '#matchmaking' || location.hash === '#queue')) {
    details.open = true;
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtAgent(a, bold, stackMobile, deltaHtml) {
    const label = bold ? '<strong>' + esc(a.name) + '</strong>' : esc(a.name);
    const nameHtml = a.href
      ? '<a href="' + esc(a.href) + '" class="subtle">' + label + '</a>'
      : label;
    if (stackMobile) {
      return nameHtml + ' <span class="agent-ver"><code class="muted">' +
        esc(a.version) + '</code>' + (deltaHtml || '') + '</span>';
    }
    return nameHtml + ' <code class="muted">' + esc(a.version) + '</code>' + (deltaHtml || '');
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

  function fillQuadNodes(sigmaTau, cTau, cHalf) {
    if (sigmaTau <= 0) {
      cTau[0] = 2;
      cHalf[0] = 2;
      return 1;
    }
    for (let k = 0; k < QUAD_HALF_POINTS; k++) {
      const tau = sigmaTau * QUAD_Z[k];
      cTau[k] = tau === 0 ? 2 : 2 * Math.cosh(tau);
      cHalf[k] = tau === 0 ? 2 : 2 * Math.cosh(0.5 * tau);
    }
    return QUAD_HALF_POINTS;
  }

  function evalPairLogLik(p, delta, loops, cTau, cHalf, tieKappa, logKappa) {
    const u = Math.abs(delta);
    const emh = Math.exp(-0.5 * u), emu = emh * emh, em2u = emu * emu;
    const twoCoshD = 1 + em2u, twoCoshHalf = emh * (1 + emu);
    const k2 = tieKappa * tieKappa;
    const hasHalf = tieKappa > 0 && (p.wt > 0 || p.tl > 0);
    let A = 0, B = 0, C = 0;
    for (let k = 0; k < loops; k++) {
      const w = loops === 1 ? 1 : QUAD_W[k];
      const splitNum = cTau[k] + k2;
      const q = 1 / (twoCoshD + tieKappa * cHalf[k] * twoCoshHalf + splitNum * emu);
      A += w * q;
      if (hasHalf) B += w * cHalf[k] * q;
      C += w * splitNum * q;
    }
    let ll = 0;
    if (p.ww > 0 || p.ll > 0) {
      const logA = Math.log(A);
      if (p.ww > 0) ll += p.ww * (delta - u + logA);
      if (p.ll > 0) ll += p.ll * (-delta - u + logA);
    }
    if (p.split > 0) ll += p.split * (-u + Math.log(C));
    if (hasHalf) {
      const logB = Math.log(B);
      if (p.wt > 0) ll += p.wt * (logKappa + 0.5 * delta - u + logB);
      if (p.tl > 0) ll += p.tl * (logKappa - 0.5 * delta - u + logB);
    }
    return ll;
  }

  function evalPairTerm(p, delta, loops, cTau, cHalf, tieKappa, logKappa) {
    const u = Math.abs(delta), s = delta >= 0 ? 1 : -1;
    const emh = Math.exp(-0.5 * u), emu = emh * emh, em2u = emu * emu;
    const twoCoshD = 1 + em2u, twoSinhD = s * (1 - em2u);
    const twoCoshHalf = emh * (1 + emu), twoSinhHalf = s * emh * (1 - emu);
    const k2 = tieKappa * tieKappa;
    const hasHalf = tieKappa > 0 && (p.wt > 0 || p.tl > 0);
    let A = 0, Ap = 0, App = 0, B = 0, Bp = 0, Bpp = 0, C = 0, Cp = 0, Cpp = 0;
    for (let k = 0; k < loops; k++) {
      const w = loops === 1 ? 1 : QUAD_W[k];
      const splitNum = cTau[k] + k2;
      const kc = tieKappa * cHalf[k];
      const D = twoCoshD + kc * twoCoshHalf + splitNum * emu;
      const Dp = twoSinhD + 0.5 * kc * twoSinhHalf;
      const Dpp = twoCoshD + 0.25 * kc * twoCoshHalf;
      const q = 1 / D, q2 = q * q;
      const qp = -Dp * q2, qpp = (2 * Dp * Dp * q - Dpp) * q2;
      A += w * q; Ap += w * qp; App += w * qpp;
      if (hasHalf) {
        const wc = w * cHalf[k];
        B += wc * q; Bp += wc * qp; Bpp += wc * qpp;
      }
      const ws = w * splitNum;
      C += ws * q; Cp += ws * qp; Cpp += ws * qpp;
    }
    let ll = 0, g = 0, w = 0;
    if (p.ww > 0 || p.ll > 0) {
      const logA = Math.log(A), gA = Ap / A, hA = gA * gA - App / A;
      if (p.ww > 0) { ll += p.ww * (delta - u + logA); g += p.ww * (1 + gA); w += p.ww * hA; }
      if (p.ll > 0) { ll += p.ll * (-delta - u + logA); g += p.ll * (-1 + gA); w += p.ll * hA; }
    }
    if (p.split > 0) {
      const gC = Cp / C, hC = gC * gC - Cpp / C;
      ll += p.split * (-u + Math.log(C)); g += p.split * gC; w += p.split * hC;
    }
    if (hasHalf) {
      const logB = Math.log(B), gB = Bp / B, hB = gB * gB - Bpp / B;
      if (p.wt > 0) {
        ll += p.wt * (logKappa + 0.5 * delta - u + logB);
        g += p.wt * (0.5 + gB); w += p.wt * hB;
      }
      if (p.tl > 0) {
        ll += p.tl * (logKappa - 0.5 * delta - u + logB);
        g += p.tl * (-0.5 + gB); w += p.tl * hB;
      }
    }
    const n = p.ww + p.wt + p.split + p.tl + p.ll;
    return {ll: ll, g: g, w: Math.max(1e-12 * n, w)};
  }

  function matchScoreVariance(delta, sigmaTau, tieKappa) {
    const u = Math.abs(delta), s = delta >= 0 ? 1 : -1;
    const emh = Math.exp(-0.5 * u), emu = emh * emh, em2u = emu * emu;
    const twoCoshD = 1 + em2u, twoSinhD = s * (1 - em2u);
    const twoCoshHalf = emh * (1 + emu), twoSinhHalf = s * emh * (1 - emu);
    const k2 = tieKappa * tieKappa;
    const loops = sigmaTau > 0 ? QUAD_HALF_POINTS : 1;
    let A = 0, Ap = 0, B = 0, Bp = 0, C = 0, Cp = 0;
    for (let k = 0; k < loops; k++) {
      const w = loops === 1 ? 1 : QUAD_W[k];
      const tau = loops === 1 ? 0 : sigmaTau * QUAD_Z[k];
      const cTau = tau === 0 ? 2 : 2 * Math.cosh(tau);
      const cHalf = tau === 0 ? 2 : 2 * Math.cosh(0.5 * tau);
      const splitNum = cTau + k2;
      const kc = tieKappa * cHalf;
      const D = twoCoshD + kc * twoCoshHalf + splitNum * emu;
      const Dp = twoSinhD + 0.5 * kc * twoSinhHalf;
      const q = 1 / D, qp = -Dp * q * q;
      A += w * q; Ap += w * qp;
      if (tieKappa > 0) { const wc = w * cHalf; B += wc * q; Bp += wc * qp; }
      const ws = w * splitNum;
      C += ws * q; Cp += ws * qp;
    }
    const gA = Ap / A, gSplit = Cp / C;
    const pWW = Math.exp(delta - u) * A;
    const pLL = Math.exp(-delta - u) * A;
    const pSplit = Math.exp(-u) * C;
    const gWW = 1 + gA, gLL = -1 + gA;
    let info = pWW * gWW * gWW + pSplit * gSplit * gSplit + pLL * gLL * gLL;
    if (tieKappa > 0) {
      const gB = Bp / B;
      const pWT = tieKappa * Math.exp(0.5 * delta - u) * B;
      const pTL = tieKappa * Math.exp(-0.5 * delta - u) * B;
      const gWT = 0.5 + gB, gTL = -0.5 + gB;
      info += pWT * gWT * gWT + pTL * gTL * gTL;
    }
    return info;
  }

  function evalDataLogLik(active, theta, loops, cTau, cHalf, tieKappa) {
    const logK = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
    let total = 0;
    for (let k = 0; k < active.length; k++) {
      const p = active[k];
      total += evalPairLogLik(p, theta[p.i] - theta[p.j], loops, cTau, cHalf, tieKappa, logK);
    }
    return total;
  }

  function optimizeTieKappa(active, theta, loops, cTau, cHalf) {
    let lo = Math.log(1e-6), hi = Math.log(MAX_TIE_KAPPA);
    let x1 = hi - GOLDEN_RATIO * (hi - lo), x2 = lo + GOLDEN_RATIO * (hi - lo);
    let f1 = evalDataLogLik(active, theta, loops, cTau, cHalf, Math.exp(x1));
    let f2 = evalDataLogLik(active, theta, loops, cTau, cHalf, Math.exp(x2));
    for (let it = 0; it < 28; it++) {
      if (f1 < f2) {
        lo = x1; x1 = x2; f1 = f2; x2 = lo + GOLDEN_RATIO * (hi - lo);
        f2 = evalDataLogLik(active, theta, loops, cTau, cHalf, Math.exp(x2));
      } else {
        hi = x2; x2 = x1; f2 = f1; x1 = hi - GOLDEN_RATIO * (hi - lo);
        f1 = evalDataLogLik(active, theta, loops, cTau, cHalf, Math.exp(x1));
      }
    }
    return Math.exp(0.5 * (lo + hi));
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
      if (p.i === p.j || p.i < 0 || p.i >= M || p.j < 0 || p.j >= M) continue;
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n === 0) continue;
      sweeps += p.ww + p.ll;
      half += p.wt + p.tl;
      splits += p.split;
      active.push(p);
    }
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
    const cTau = new Float64Array(QUAD_HALF_POINTS);
    const cHalf = new Float64Array(QUAD_HALF_POINTS);

    function solveThetaFor(x, s, kappa, tol) {
      const loops = fillQuadNodes(s, cTau, cHalf);
      const logK = kappa > 0 ? Math.log(kappa) : -Infinity;
      function evalObj(v) {
        let val = 0;
        for (let i = 0; i < M; i++) val -= 0.5 * PRIOR_PREC * v[i] * v[i];
        for (let k = 0; k < active.length; k++) {
          const p = active[k];
          val += evalPairLogLik(p, v[p.i] - v[p.j], loops, cTau, cHalf, kappa, logK);
        }
        return val;
      }
      let lastObj = 0;
      for (let iter = 0; iter < 25; iter++) {
        H.fill(0);
        let obj = 0;
        for (let i = 0; i < M; i++) {
          grad[i] = -PRIOR_PREC * x[i];
          H[i * M + i] = PRIOR_PREC;
          obj -= 0.5 * PRIOR_PREC * x[i] * x[i];
        }
        for (let k = 0; k < active.length; k++) {
          const p = active[k];
          const term = evalPairTerm(p, x[p.i] - x[p.j], loops, cTau, cHalf, kappa, logK);
          obj += term.ll;
          grad[p.i] += term.g; grad[p.j] -= term.g;
          H[p.i * M + p.i] += term.w; H[p.j * M + p.j] += term.w;
          H[p.i * M + p.j] -= term.w; H[p.j * M + p.i] -= term.w;
        }
        lastObj = obj;
        let maxG = 0;
        for (let i = 0; i < M; i++) maxG = Math.max(maxG, Math.abs(grad[i]));
        if (maxG < tol) break;
        cholesky(H, M, L);
        solveChol(L, grad, M, step, scr);
        let alpha = 1.0;
        let candObj = obj;
        let accepted = false;
        while (alpha > 1e-6) {
          for (let i = 0; i < M; i++) cand[i] = x[i] + alpha * step[i];
          candObj = evalObj(cand);
          if (candObj >= obj - 1e-12) { accepted = true; break; }
          alpha *= 0.5;
        }
        let maxS = 0;
        for (let i = 0; i < M; i++) {
          const d = alpha * step[i];
          x[i] += d;
          maxS = Math.max(maxS, Math.abs(d));
        }
        lastObj = accepted ? candObj : evalObj(x);
        if (maxS < tol) break;
      }
      return lastObj - 0.5 * (s / PRIOR_TEAM_STD) * (s / PRIOR_TEAM_STD);
    }

    function optimizeSigmaTau(initTheta, kappa) {
      const work = new Float64Array(initTheta);
      const zeroTheta = new Float64Array(M);
      const bestTheta = new Float64Array(M);
      let zeroVal = -Infinity, bestVal = -Infinity, bestIdx = 0;
      for (let g = 0; g < SIGMA_TAU_GRID.length; g++) {
        const val = solveThetaFor(work, SIGMA_TAU_GRID[g], kappa, 1e-6);
        if (g === 0) { zeroVal = val; zeroTheta.set(work); }
        if (val > bestVal) { bestVal = val; bestIdx = g; bestTheta.set(work); }
      }
      let lo = bestIdx === 0 ? 0 : SIGMA_TAU_GRID[bestIdx - 1];
      let hi = bestIdx === SIGMA_TAU_GRID.length - 1 ? MAX_SIGMA_TAU : SIGMA_TAU_GRID[bestIdx + 1];
      let x1 = hi - GOLDEN_RATIO * (hi - lo), x2 = lo + GOLDEN_RATIO * (hi - lo);
      const t1 = new Float64Array(bestTheta), t2 = new Float64Array(bestTheta);
      let f1 = solveThetaFor(t1, x1, kappa, 1e-6);
      let f2 = solveThetaFor(t2, x2, kappa, 1e-6);
      while (hi - lo > 1e-3) {
        if (f1 < f2) {
          lo = x1; x1 = x2; f1 = f2; t1.set(t2);
          x2 = lo + GOLDEN_RATIO * (hi - lo);
          f2 = solveThetaFor(t2, x2, kappa, 1e-6);
        } else {
          hi = x2; x2 = x1; f2 = f1; t2.set(t1);
          x1 = hi - GOLDEN_RATIO * (hi - lo);
          f1 = solveThetaFor(t1, x1, kappa, 1e-6);
        }
      }
      const candS = 0.5 * (lo + hi);
      const candT = new Float64Array(f1 >= f2 ? t1 : t2);
      const candVal = solveThetaFor(candT, candS, kappa, 1e-6);
      if (zeroVal >= candVal) return {sigmaTau: 0, theta: zeroTheta};
      return {sigmaTau: candS, theta: candT};
    }

    let sigmaTau = 0, tieKappa = 0;
    if (active.length > 0) {
      if (half > 0) {
        tieKappa = Math.min(2.0, Math.max(1e-4, half / Math.max(1, 2 * (sweeps + splits))));
      }
      const pass1 = optimizeSigmaTau(theta, tieKappa);
      sigmaTau = pass1.sigmaTau;
      theta.set(pass1.theta);
      if (half > 0) {
        for (let cyc = 0; cyc < 2; cyc++) {
          const loops = fillQuadNodes(sigmaTau, cTau, cHalf);
          const nextK = optimizeTieKappa(active, theta, loops, cTau, cHalf);
          const changed = Math.abs(nextK - tieKappa) > 1e-4 * Math.max(1, tieKappa);
          tieKappa = nextK;
          if (!changed) break;
          const pass2 = optimizeSigmaTau(theta, tieKappa);
          sigmaTau = pass2.sigmaTau;
          theta.set(pass2.theta);
        }
      }
      solveThetaFor(theta, sigmaTau, tieKappa, 1e-12);
    }

    const rawTheta = new Float64Array(theta);
    const H0 = new Float64Array(M * M);
    const actualPlayed = new Uint8Array(M);
    const hasPlayed = new Uint8Array(M);
    const deg = new Float64Array(M);
    for (let i = 0; i < M; i++) H0[i * M + i] = PRIOR_PREC;
    const finalLoops = fillQuadNodes(sigmaTau, cTau, cHalf);
    const finalLogK = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
    for (let k = 0; k < active.length; k++) {
      const p = active[k];
      const w = evalPairTerm(
        p, theta[p.i] - theta[p.j], finalLoops, cTau, cHalf, tieKappa, finalLogK
      ).w;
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
      const w = matchScoreVariance(theta[e.i] - theta[e.j], sigmaTau, tieKappa);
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
      deg: deg, sigmaTau: sigmaTau, tieKappa: tieKappa,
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

  function scoreLadderPairs(ladder, solved, am, pm, ranked, all) {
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
        const rankedGuard = Boolean(ladder.settling && ranked && ranked[i] && ranked[j]);
        const guardReason = newcomerGuard ? 'newcomer' : (rankedGuard ? 'ranked' : null);
        const guarded = guardReason !== null;
        if (!all && guarded) continue;
        const mij = pm[i * M + j];
        const diff = solved.theta[i] - solved.theta[j];
        const varDiff = Math.max(
          1e-12,
          solved.cov[i * M + i] + solved.cov[j * M + j] - 2 * solved.cov[i * M + j]
        );
        const v = matchScoreVariance(diff, solved.sigmaTau, solved.tieKappa);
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

  function initRankedFlags(ladder) {
    if (!ladder.settling) return null;
    const flags = new Uint8Array(ladder.agents.length);
    for (let i = 0; i < ladder.agents.length; i++) {
      if (ladder.agents[i].ranked) flags[i] = 1;
    }
    return flags;
  }

  function pickTopPair(ladder, solved, am, pm, ranked) {
    return scoreLadderPairs(ladder, solved, am, pm, ranked, false);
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
    const sims = list.map(function(l) {
      const M = l.agents.length;
      const pairCounts = l.pairs.map(function(p) { return Object.assign({}, p); });
      const solved = solveLadder(M, pairCounts, [], l.anchorIndex);
      const t = tallyMatches(M, pairCounts);
      const ranked = initRankedFlags(l);
      return {
        spec: l,
        M: M,
        pairCounts: pairCounts,
        expected: [],
        lastMatchNumber: l.lastMatchNumber,
        solved: solved,
        am: t.am,
        pm: t.pm,
        ranked: ranked,
        top: pickTopPair(l, solved, t.am, t.pm, ranked),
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
      if (sl.ranked) {
        for (let idx = 0; idx < sl.M; idx++) {
          if (
            sl.spec.agents[idx].playable &&
            !sl.ranked[idx] &&
            sl.solved.sigma[idx] * ELO_SCALE <= ${ratings.RANKED_MAX_SE}
          ) {
            sl.ranked[idx] = 1;
          }
        }
      }
      if (s + 1 < STEPS) sl.top = pickTopPair(sl.spec, sl.solved, sl.am, sl.pm, sl.ranked);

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
      const slotHtml = '<span class="muted">' + (r.step + 1) + '</span>';
      const score = showCross ? r.eff : r.pick.score;
      const p1Win = r.mode === 'W', p2Win = r.mode === 'L';
      return '<tr class="battle-row' + (isExp ? ' expanded' : '') +
        '" data-mm-step="' + r.step + '" tabindex="0" aria-expanded="' +
        (isExp ? 'true' : 'false') + '">' +
        '<td><span class="battle-toggle" aria-hidden="true">\\u25b8</span>' + slotHtml + '</td>' +
        (showCross ? '<td><strong>' + esc(r.ladder.name) + '</strong></td>' : '') +
        '<td>' + fmtAgent(r.agentA, p1Win, true, r.mode !== 'E' ? fmtDelta(r.preA, r.postA) : '') +
          '</td>' +
        '<td>' + fmtAgent(r.agentB, p2Win, true, r.mode !== 'E' ? fmtDelta(r.preB, r.postB) : '') +
          '</td>' +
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
          ladder, solved, t.am, t.pm, initRankedFlags(ladder), true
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
          ? (p.guardReason === 'ranked'
            ? ' <span class="warn" title="Both entrants are already ranked while this ladder ' +
              'is settling">ranked</span>'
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
