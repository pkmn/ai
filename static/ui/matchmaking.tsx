import * as ratings from '../../server/ratings';
import {Child} from '../dom';

import * as fmt from './format';

export interface SerializedMatchmakingAgent {
  versionId?: number;
  name: string;
  version: string;
  href?: string;
  hot: boolean;
  playable: boolean;
  ranked?: boolean;
  matchmakingWeight?: number;
}

export interface SerializedMatchmakingLadder {
  id: string;
  name: string;
  lastMatchNumber: number;
  anchorIndex: number;
  settling?: boolean;
  matchmakingWeight?: number;
  agentWeightEpoch?: number;
  ladderMatchCount?: number;
  agents: SerializedMatchmakingAgent[];
  pairs: ratings.PairMatchCounts[];
}

export interface MatchmakingClientPayload {
  page: 'battles' | 'ladder';
  initialScope: string;
  globalMatchCount: number;
  ladderWeightEpoch?: number;
  ladderWeightStep?: number;
  configuredLadderWeightTotal?: number;
  hasAnyLadderWeight?: boolean;
  exploit: number;
  agingRate: number;
  maxWaitCycles: number;
  hasResidency: boolean;
  ladders: SerializedMatchmakingLadder[];
}

export interface MatchmakingAgentLabel {
  name: string;
  version: string;
  href?: string;
}

export function renderMatchmakingAgentCell(
  agent: MatchmakingAgentLabel,
  bold = false,
  stackMobile = false,
  eloDelta?: {eloBefore?: number; eloAfter?: number}
): Child {
  const nameEl = fmt.renderAgentLink(agent.name, agent.href, bold);
  const deltaNode = eloDelta ? fmt.renderEloDeltaNode(eloDelta) : undefined;
  return stackMobile ? (
    <>
      {nameEl}{' '}
      <span className='agent-ver'>
        <code className='muted'>{agent.version}</code>
        {deltaNode}
      </span>
    </>
  ) : (
    <>
      {nameEl}{' '}
      <code className='muted'>{agent.version}</code>
      {deltaNode}
    </>
  );
}

export function renderMatchupInline(
  a: MatchmakingAgentLabel,
  b: MatchmakingAgentLabel,
  bold = false
): Child {
  return (
    <>
      {renderMatchmakingAgentCell(a, bold)}{' '}
      <span className='muted'>vs.</span>{' '}
      {renderMatchmakingAgentCell(b, bold)}
    </>
  );
}

export function renderMatchmakingSummary(opts: {
  showCross: boolean;
  ladderName: string;
  agentA: MatchmakingAgentLabel;
  agentB: MatchmakingAgentLabel;
}): Child {
  return (
    <>
      {'Next: '}
      {opts.showCross && <><strong>{opts.ladderName}</strong>{' — '}</>}
      {renderMatchupInline(opts.agentA, opts.agentB)}
    </>
  );
}

export type QueueOutcomeMode = 'E' | 'W' | 'T' | 'L';

export interface QueueRowPlayer {
  index?: number;
  agent: MatchmakingAgentLabel;
  preElo: number;
  postElo?: number;
}

export interface QueueRowRenderItem {
  step: number;
  ladderId?: string;
  ladderName: string;
  p1: QueueRowPlayer;
  p2: QueueRowPlayer;
  mode: QueueOutcomeMode;
  breakdown: ratings.MatchPickBreakdown;
  score: number;
}

export function renderQueueRowPair(opts: {
  row: QueueRowRenderItem;
  showCross: boolean;
  showAging?: boolean;
  expanded?: boolean;
  eloShift?: number;
}): Child {
  const {row: r, showCross, showAging = showCross, expanded = false, eloShift = 0} = opts;
  const colSpan = 9 + (showCross ? 1 : 0) + (showAging ? 1 : 0);
  const bd = r.breakdown;
  const diffElo = Math.abs(Math.round(r.p1.preElo - r.p2.preElo));
  const p1Win = r.mode === 'W';
  const p2Win = r.mode === 'L';
  const showDelta = r.mode !== 'E' && r.p1.postElo !== undefined && r.p2.postElo !== undefined;

  return (
    <>
      <tr
        className={expanded ? 'battle-row expanded' : 'battle-row'}
        data-mm-step={String(r.step)}
        tabIndex={0}
        aria-expanded={expanded ? 'true' : 'false'}
      >
        <td>
          <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
          <span className='muted'>{r.step + 1}</span>
        </td>
        {showCross && <td><strong>{r.ladderName}</strong></td>}
        <td>
          {renderMatchmakingAgentCell(
            r.p1.agent,
            p1Win,
            true,
            showDelta
              ? {
                eloBefore: Math.round(r.p1.preElo + eloShift),
                eloAfter: Math.round(r.p1.postElo! + eloShift),
              }
              : undefined
          )}
        </td>
        <td>
          {renderMatchmakingAgentCell(
            r.p2.agent,
            p2Win,
            true,
            showDelta
              ? {
                eloBefore: Math.round(r.p2.preElo + eloShift),
                eloAfter: Math.round(r.p2.postElo! + eloShift),
              }
              : undefined
          )}
        </td>
        <td className='center'>
          <span className='wtl-group' role='group' aria-label={`Outcome for slot ${r.step + 1}`}>
            <button
              type='button'
              className={r.mode === 'E' ? 'wtl-btn active-e' : 'wtl-btn'}
              data-wtl-step={String(r.step)}
              data-wtl='E'
              title='Expected outcome (no override)'
            >
              E
            </button>
            <button
              type='button'
              className={r.mode === 'W' ? 'wtl-btn active-w' : 'wtl-btn'}
              data-wtl-step={String(r.step)}
              data-wtl='W'
              title={`${r.p1.agent.name} 2–0`}
            >
              W
            </button>
            <button
              type='button'
              className={r.mode === 'T' ? 'wtl-btn active-t' : 'wtl-btn'}
              data-wtl-step={String(r.step)}
              data-wtl='T'
              title='1–1 split'
            >
              T
            </button>
            <button
              type='button'
              className={r.mode === 'L' ? 'wtl-btn active-l' : 'wtl-btn'}
              data-wtl-step={String(r.step)}
              data-wtl='L'
              title={`${r.p2.agent.name} 2–0`}
            >
              L
            </button>
          </span>
        </td>
        <td className='num col-info'>{fmt.formatMillinats(bd.info)}</td>
        <td className='num col-focus'>{bd.focus.toFixed(2)}×</td>
        <td className='num col-rep'>{bd.repeat.toFixed(2)}×</td>
        {showAging && (
          <td
            className='num col-age'
            title={bd.ladderWeight !== undefined
              ? `Scheduled via ${bd.ladderWeight}% ladder weight`
              : undefined}
          >
            {bd.ladderWeight !== undefined
              ? <span className='muted'>—</span>
              : `${bd.aging.toFixed(2)}×`}
          </td>
        )}
        <td className='num col-res'>{bd.residency.toFixed(2)}×</td>
        <td className='num'><strong>{fmt.formatMillinats(r.score)}</strong></td>
      </tr>
      <tr
        className={expanded ? 'battle-detail-row' : 'battle-detail-row hide'}
        data-mm-detail={String(r.step)}
      >
        <td colSpan={colSpan}>
          <div className='detail-kv'>
            {bd.ladderWeight !== undefined && (
              <span><span className='muted'>Share:</span> {bd.ladderWeight}%</span>
            )}
            {bd.featuredAgentWeight !== undefined && (
              <span>
                <span className='muted'>Featured:</span>{' '}
                {bd.featuredAgentIndex === r.p1.index
                  ? `${r.p1.agent.name} ${r.p1.agent.version}`
                  : `${r.p2.agent.name} ${r.p2.agent.version}`}{' '}
                ({bd.featuredAgentWeight}%)
              </span>
            )}
            <span><span className='muted'>H2H:</span> {bd.pairMatches}</span>
            <span><span className='muted'>ΔElo:</span> {diffElo}</span>
            <span>
              <span className='muted'>SE(Δ):</span> ±{Math.round(bd.seDiffElo)}
            </span>
            <span><span className='muted'>v(Δ):</span> {bd.variance.toFixed(3)}</span>
            <span>
              <span className='muted'>Elo:</span>{' '}
              <span data-mm-elo={String(r.p1.preElo)}>{Math.round(r.p1.preElo + eloShift)}</span>
              {' vs. '}
              <span data-mm-elo={String(r.p2.preElo)}>{Math.round(r.p2.preElo + eloShift)}</span>
              {showDelta && (
                <>
                  {' \u2192 '}
                  <span data-mm-elo={String(r.p1.postElo!)}>
                    {Math.round(r.p1.postElo! + eloShift)}
                  </span>
                  {' vs. '}
                  <span data-mm-elo={String(r.p2.postElo!)}>
                    {Math.round(r.p2.postElo! + eloShift)}
                  </span>
                </>
              )}
            </span>
          </div>
        </td>
      </tr>
    </>
  );
}

export function renderPairRow(opts: {
  rankNum: number;
  agentA: MatchmakingAgentLabel;
  agentB: MatchmakingAgentLabel;
  diffElo: number;
  pair: ratings.ScoredPair;
}): Child {
  const {rankNum, agentA, agentB, diffElo, pair: p} = opts;
  return (
    <tr className={p.guarded ? 'secondary' : undefined}>
      <td className='muted'>{p.guarded ? '—' : rankNum}</td>
      <td>
        {renderMatchupInline(agentA, agentB)}
        {p.guarded ? (
          <>
            {' '}
            <span
              className='guard-tag'
              title={
                p.guardReason === 'ranked'
                  ? 'Both entrants are already ranked while this ladder is settling'
                  : 'Two 0-match newcomers are not paired while played entrants exist'
              }
            >
              {p.guardReason === 'ranked' ? 'ranked' : 'unplayed'}
            </span>
          </>
        ) : undefined}
      </td>
      <td className='num'>{p.pairMatches}</td>
      <td className='num'>{diffElo}</td>
      <td className='num'>±{Math.round(p.seDiffElo)}</td>
      <td className='num'>{p.variance.toFixed(2)}</td>
      <td className='num col-info'>{fmt.formatMillinats(p.info)}</td>
      <td className='num col-focus'>{p.focus.toFixed(2)}×</td>
      <td className='num col-rep'>{p.repeat.toFixed(2)}×</td>
      <td className='num col-res'>{p.residency.toFixed(2)}×</td>
      <td className='num'>
        {p.guarded
          ? <span className='muted'>—</span>
          : <strong>{fmt.formatMillinats(p.score)}</strong>}
      </td>
    </tr>
  );
}

function buildClientAgentIds(agents: readonly SerializedMatchmakingAgent[]): Int32Array {
  const map = new Map<string, number>();
  const out = new Int32Array(agents.length);
  for (let i = 0; i < agents.length; i++) {
    let id = map.get(agents[i].name);
    if (id === undefined) {
      id = map.size + 1;
      map.set(agents[i].name, id);
    }
    out[i] = id;
  }
  return out;
}

export function buildClientProjectionEntry(opts: {
  spec: SerializedMatchmakingLadder;
  pairs: ratings.PairMatchCounts[];
  lastMatchNumber: number;
  exploit: number;
  hasResidency: boolean;
  rankedAgents?: Uint8Array;
}): {
  entry: ratings.ExpectedProjectionEntry;
  elos: Float64Array;
  pairs: ratings.PairMatchCounts[];
} {
  const {spec, pairs, lastMatchNumber, exploit, hasResidency, rankedAgents} = opts;
  const M = spec.agents.length;
  const solved = ratings.computeLadderRatings(M, pairs, {anchorIndex: spec.anchorIndex});
  const agentMatches = new Int32Array(M);
  const pairMatches = new Int32Array(M * M);
  let visibleMatches = 0;
  for (const p of pairs) {
    const n = p.ww + p.wt + p.split + p.tl + p.ll;
    visibleMatches += n;
    agentMatches[p.i] += n;
    agentMatches[p.j] += n;
    pairMatches[p.i * M + p.j] += n;
    pairMatches[p.j * M + p.i] += n;
  }
  let initialVisibleMatches = 0;
  if (spec.ladderMatchCount !== undefined) {
    for (const p of spec.pairs) {
      initialVisibleMatches += p.ww + p.wt + p.split + p.tl + p.ll;
    }
  }
  const hiddenMatches = spec.ladderMatchCount !== undefined
    ? Math.max(0, spec.ladderMatchCount - initialVisibleMatches)
    : 0;
  const ladderMatchCount = visibleMatches + hiddenMatches;
  const activeAgentIndices: number[] = [];
  const distinctNames = new Set<string>();
  const ranked = rankedAgents ? new Uint8Array(rankedAgents) : new Uint8Array(M);
  let agentWeights: Uint8Array | undefined;
  let versionIds: Int32Array | undefined;
  for (let i = 0; i < M; i++) {
    if (spec.agents[i].playable) {
      activeAgentIndices.push(i);
      distinctNames.add(spec.agents[i].name);
    }
    if (!rankedAgents && spec.settling && spec.agents[i].ranked) {
      ranked[i] = 1;
    }
    const w = spec.agents[i].matchmakingWeight;
    if (w !== undefined && w > 0) {
      if (!agentWeights) agentWeights = new Uint8Array(M);
      agentWeights[i] = w;
    }
    if (spec.agents[i].versionId !== undefined) {
      if (!versionIds) versionIds = new Int32Array(M);
      versionIds[i] = spec.agents[i].versionId!;
    }
  }
  const sigma = new Float64Array(M);
  for (let i = 0; i < M; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;
  const residencyMultipliers = hasResidency
    ? ratings.computeResidencyMatrix(spec.agents.map(a => a.hot))
    : undefined;
  const state: ratings.LadderMatchState = {
    id: spec.id,
    theta: solved.theta,
    sigma,
    covariance: solved.covariance,
    degree: solved.degree,
    sigmaTau: solved.sigmaTau,
    tieKappa: solved.tieKappa,
    agentMatches,
    pairMatches,
    activeAgentIndices,
    agentIds: buildClientAgentIds(spec.agents),
    minAgents: Math.min(2, distinctNames.size),
    lastMatchNumber,
    residencyMultipliers,
    settling: spec.settling,
    rankedAgents: spec.settling ? ranked : undefined,
    ...(spec.matchmakingWeight !== undefined ? {matchmakingWeight: spec.matchmakingWeight} : {}),
    ...(agentWeights ? {agentWeights} : {}),
    ...(agentWeights && versionIds ? {versionIds} : {}),
    ...(spec.agentWeightEpoch !== undefined ? {agentWeightEpoch: spec.agentWeightEpoch} : {}),
    ...(spec.ladderMatchCount !== undefined ? {ladderMatchCount} : {}),
  };
  return {
    entry: ratings.initExpectedProjectionEntry(state, exploit),
    elos: solved.elo,
    pairs,
  };
}

export function projectClientMatchmakingQueue(
  data: MatchmakingClientPayload,
  activeScope: string,
  overrides: readonly QueueOutcomeMode[],
  steps = 10
): {schedule: QueueRowRenderItem[]; overrideCount: number} {
  const showCross = data.page === 'battles' && activeScope === 'all';
  const selectedSpecs = showCross
    ? data.ladders.filter(l => l.matchmakingWeight !== 0)
    : data.ladders.filter(l => l.id === activeScope);
  if (selectedSpecs.length === 0) return {schedule: [], overrideCount: 0};

  const scheduleOpts: ratings.ArenaScheduleOptions = showCross
    ? {
      ladderWeightEpoch: data.ladderWeightEpoch ?? 0,
      configuredLadderWeightTotal: data.configuredLadderWeightTotal,
      hasAnyLadderWeight: data.hasAnyLadderWeight,
    }
    : {};
  const initCrossSchedule = showCross
    ? ratings.resolveCrossLadderSchedule(selectedSpecs, scheduleOpts)
    : undefined;
  const showAging = showCross && (
    !initCrossSchedule?.hasWeights || initCrossSchedule.effectiveNormalWeight > 0
  );
  const states = selectedSpecs.map(spec => {
    const clonedPairs = spec.pairs.map(p => ({...p}));
    const expectedSteps: Array<{i: number; j: number; variance: number}> = [];
    return {
      spec,
      expectedSteps,
      ...buildClientProjectionEntry({
        spec,
        pairs: clonedPairs,
        lastMatchNumber: spec.lastMatchNumber,
        exploit: data.exploit,
        hasResidency: data.hasResidency,
      }),
    };
  });

  const schedule: QueueRowRenderItem[] = [];
  let gCount = data.globalMatchCount;
  let weightStep = data.ladderWeightStep ??
    Math.max(0, data.globalMatchCount - (data.ladderWeightEpoch ?? 0));
  let overrideCount = 0;

  for (let s = 0; s < steps; s++) {
    const eligible = states.filter(st => st.entry.topPair !== undefined);
    if (eligible.length === 0) break;

    let chosenSt: (typeof states)[number] | undefined;
    let chosenAging = 1.0;
    let chosenLadderWeight: number | undefined;

    if (showCross) {
      const cross = ratings.resolveCrossLadderSchedule(
        eligible.map(st => ({
          id: st.spec.id,
          matchmakingWeight: st.spec.matchmakingWeight,
          st,
        })),
        scheduleOpts
      );
      if (cross.hasWeights) {
        if (cross.weightedBuckets.length === 0) break;
        const picked = ratings.selectWeightedBucket(
          cross.weightedBuckets,
          weightStep
        );
        if (!picked) break;
        if (picked.value) {
          chosenSt = picked.value.st;
          chosenAging = 1.0;
          chosenLadderWeight = picked.value.matchmakingWeight;
        } else {
          const poolStates = cross.unweighted.map(u => u.st);
          const K = poolStates.length;
          if (K === 0) break;
          const normalScale = cross.effectiveNormalWeight / 100;
          const maxWait = Math.ceil((data.maxWaitCycles * K) / normalScale);
          const starved = poolStates.filter(
            st => gCount - st.entry.state.lastMatchNumber >= maxWait
          );
          const pool = starved.length > 0 ? starved : poolStates;
          let bestScore = -1;
          for (const st of pool) {
            const pair = st.entry.topPair;
            if (!pair) continue;
            const wait = Math.max(0, gCount - st.entry.state.lastMatchNumber);
            const aging = 1 + data.agingRate * ((wait * normalScale) / K);
            const score = pair.score * aging;
            if (score > bestScore) {
              bestScore = score;
              chosenSt = st;
              chosenAging = aging;
            }
          }
        }
      }
    }

    if (!chosenSt) {
      const K = eligible.length;
      const starved = eligible.filter(
        st => gCount - st.entry.state.lastMatchNumber >= data.maxWaitCycles * K
      );
      const pool = starved.length > 0 ? starved : eligible;
      let bestScore = -1;
      for (const st of pool) {
        const pair = st.entry.topPair;
        if (!pair) continue;
        const wait = Math.max(0, gCount - st.entry.state.lastMatchNumber);
        const aging = showCross ? 1 + data.agingRate * (wait / K) : 1.0;
        const score = pair.score * aging;
        if (score > bestScore) {
          bestScore = score;
          chosenSt = st;
          chosenAging = aging;
        }
      }
    }

    const st = chosenSt;
    const pair = st?.entry.topPair;
    if (!st || !pair) break;
    const aging = chosenAging;
    const i = pair.agentI;
    const j = pair.agentJ;
    const mode = overrides[s] || 'E';
    if (mode !== 'E') overrideCount++;

    const preEloA = st.elos[i];
    const preEloB = st.elos[j];
    let postEloA: number | undefined;
    let postEloB: number | undefined;

    gCount++;
    weightStep++;

    if (mode === 'E') {
      st.expectedSteps.push({i, j, variance: pair.variance});
      ratings.advanceExpectedProjectionEntry(
        st.entry,
        i,
        j,
        pair.variance,
        gCount,
        data.exploit
      );
    } else {
      const low = Math.min(i, j);
      const high = Math.max(i, j);
      let pairRow = st.pairs.find(p => p.i === low && p.j === high);
      if (!pairRow) {
        pairRow = {i: low, j: high, ww: 0, wt: 0, split: 0, tl: 0, ll: 0};
        st.pairs.push(pairRow);
      }
      if (mode === 'T') pairRow.split += 1;
      else if ((mode === 'W') === (i === low)) pairRow.ww += 1;
      else pairRow.ll += 1;

      const rebuilt = buildClientProjectionEntry({
        spec: st.spec,
        pairs: st.pairs,
        lastMatchNumber: gCount,
        exploit: data.exploit,
        hasResidency: data.hasResidency,
        rankedAgents: st.entry.state.rankedAgents,
      });
      for (const exp of st.expectedSteps) {
        ratings.advanceExpectedProjectionEntry(
          rebuilt.entry,
          exp.i,
          exp.j,
          exp.variance,
          gCount,
          data.exploit
        );
      }
      if (rebuilt.entry.state.settling && rebuilt.entry.state.rankedAgents) {
        for (const idx of rebuilt.entry.state.activeAgentIndices) {
          if (
            rebuilt.entry.state.rankedAgents[idx] === 0 &&
            rebuilt.entry.state.sigma[idx] * ratings.ELO_SCALE <= ratings.RANKED_MAX_SE
          ) {
            rebuilt.entry.state.rankedAgents[idx] = 1;
          }
        }
        const ev = ratings.evaluateLadderMatchmaking(rebuilt.entry.state, data.exploit);
        const feat = ev.featuredAgent;
        rebuilt.entry.topPair = feat
          ? ev.pairs.find(p => !p.guarded && (p.agentI === feat.index || p.agentJ === feat.index))
          : ev.pairs.find(p => !p.guarded);
      }
      st.entry = rebuilt.entry;
      st.elos = rebuilt.elos;
      postEloA = Math.round(st.elos[i]);
      postEloB = Math.round(st.elos[j]);
    }

    const bd = ratings.toPickBreakdown(pair, aging, chosenLadderWeight);
    const score = showAging ? bd.score : bd.score / Math.max(1e-9, bd.aging);
    schedule.push({
      step: s,
      ladderId: st.spec.id,
      ladderName: st.spec.name,
      p1: {index: i, agent: st.spec.agents[i], preElo: preEloA, postElo: postEloA},
      p2: {index: j, agent: st.spec.agents[j], preElo: preEloB, postElo: postEloB},
      mode,
      breakdown: bd,
      score,
    });
  }

  return {schedule, overrideCount};
}
