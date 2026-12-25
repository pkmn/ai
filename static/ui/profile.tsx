import type * as arena from '../../server/arena';
import {Child, Html} from '../dom';

import {renderBattleDetailNode} from './battles';
import * as fmt from './format';

export interface ProfileCompareRecord {
  wins: number;
  ties: number;
  losses: number;
  scorePct: number;
}

export interface ProfileCompareSharedOpponent {
  versionId: number;
  slug: string;
  name: string;
  version: string;
  href: string;
  elo: number;
  ci: number;
  rep: ProfileCompareRecord;
  target: ProfileCompareRecord;
}

export interface ProfileCompareData {
  repLabel: string;
  repName: string;
  repVersion: string;
  repElo: number;
  repSe: number;
  targetLabel: string;
  targetName: string;
  targetVersion: string;
  targetRetired?: boolean;
  targetElo: number;
  targetSe: number;
  diffSe?: number;
  direct?: ProfileCompareRecord;
  los?: number;
  shared: ProfileCompareSharedOpponent[];
}

function shortMatchId(id: string, slot: string): string {
  const match = /-0*(\d+)$/.exec(id);
  return match ? `#${match[1]}` : slot.toUpperCase();
}

export function renderProfileMatchRowPair(opts: {
  match: arena.BattleHistoryEntry;
  agentSlug: string;
  activeVersion?: string;
  ladderHash: string;
  resolveHref: fmt.AgentHrefResolver;
  nowSeconds: number;
  expanded?: boolean;
  hidden?: boolean;
}): Child {
  const {
    match: m,
    agentSlug,
    activeVersion = 'all',
    ladderHash,
    resolveHref,
    nowSeconds,
    expanded = false,
    hidden = false,
  } = opts;
  const bothOurs = m.p1.slug === agentSlug && m.p2.slug === agentSlug;
  const weAreP1 = bothOurs && activeVersion !== 'all'
    ? m.p1.version === activeVersion
    : m.p1.slug === agentSlug;
  const ourSide = weAreP1 ? m.p1 : m.p2;
  const oppSide = weAreP1 ? m.p2 : m.p1;
  const ourCat = weAreP1 ? m.category : fmt.invertCategory(m.category);

  let resNode: Html;
  if (ourCat === 'WW' || ourCat === 'WT' || ourCat === 'TW') {
    resNode = <><span className='yes'>W</span> <span className='muted'>({ourCat})</span></>;
  } else if (ourCat === 'LL' || ourCat === 'LT' || ourCat === 'TL') {
    resNode = <><span className='no'>L</span> <span className='muted'>({ourCat})</span></>;
  } else {
    resNode = <>T <span className='muted'>({ourCat})</span></>;
  }

  const oppHref = resolveHref(oppSide.slug, oppSide.name, ladderHash, oppSide.version);
  const rel = fmt.formatRelativeTime(nowSeconds, m.completedAt);
  const rowClasses = ['battle-row'];
  if (expanded) rowClasses.push('expanded');
  if (hidden) rowClasses.push('hide');

  return (
    <>
      <tr
        className={rowClasses.join(' ')}
        data-ver={ourSide.version}
        data-opp={oppSide.slug}
        tabIndex={0}
        aria-expanded={expanded ? 'true' : 'false'}
      >
        <td title={m.id}>
          <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
          <code className='battle-id-full'>{m.id}</code>
          <code className='battle-id-short'>{shortMatchId(m.id, m.slot)}</code>
        </td>
        <td>
          <code>{ourSide.version}</code>
          {fmt.renderEloDeltaNode(ourSide)}
        </td>
        <td>
          {fmt.renderAgentLink(oppSide.name, oppHref, false)}{' '}
          <code className='muted'>{oppSide.version}</code>
          {fmt.renderEloDeltaNode(oppSide)}
        </td>
        <td className='center'>{resNode}</td>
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
        <td colSpan={5}>
          {renderBattleDetailNode(m, {hideLadder: true, perspectiveSlot: weAreP1 ? 'p1' : 'p2'})}
        </td>
      </tr>
    </>
  );
}

export function renderCompareTable(
  data: ProfileCompareData,
  curOpp: string
): {tableInnerHtml: string; summaryHtml: string} {
  const shared = (data.shared || []).map(opp => ({
    opp,
    edge: opp.rep.scorePct - opp.target.scorePct,
  }));
  const dElo = data.repElo - data.targetElo;
  const seDiff = typeof data.diffSe === 'number'
    ? data.diffSe
    : Math.sqrt(data.repSe * data.repSe + data.targetSe * data.targetSe);
  const ciDiff = Math.round(1.96 * seDiff);
  const dEloStr = `${dElo >= 0 ? '+' : ''}${dElo} ±${ciDiff} Elo`;
  const summaryParts: Child[] = [
    <>vs. <strong>{data.targetLabel}</strong>: <strong>{dEloStr}</strong></>,
  ];
  if (typeof data.los === 'number') {
    summaryParts.push(<>LOS <strong>{data.los.toFixed(1)}%</strong></>);
  }
  if (data.direct) {
    const d = data.direct;
    summaryParts.push(
      `Direct ${d.wins}–${d.ties}–${d.losses} (${d.scorePct.toFixed(1)}%)`
    );
  }

  let meanA = 0;
  let meanB = 0;
  let meanEdgeNode: Child;
  if (shared.length > 0) {
    meanA = shared.reduce((s, r) => s + r.opp.rep.scorePct, 0) / shared.length;
    meanB = shared.reduce((s, r) => s + r.opp.target.scorePct, 0) / shared.length;
    const meanEdge = meanA - meanB;
    const eSign = meanEdge >= 0 ? '+' : '';
    const eCls = meanEdge >= 3 ? 'yes' : (meanEdge <= -3 ? 'no' : undefined);
    const eText = `${eSign}${meanEdge.toFixed(1)}%`;
    meanEdgeNode = eCls ? <span className={eCls}>{eText}</span> : eText;
    summaryParts.push(<>Common opp {meanEdgeNode} ({shared.length} shared)</>);
  }

  const formatHeader = (name: string, version: string, retired?: boolean) => (
    <>
      {name} <code className='muted'>{version}</code>
      {retired && <> <span className='muted'>(retired)</span></>}
    </>
  );

  const tableInnerHtml = String(
    <>
      <thead>
        <tr>
          <th className='sortable' data-col='0' data-type='str'>Shared Opponent</th>
          <th className='num sortable' data-col='1' data-type='num'>Elo</th>
          <th className='num sortable' data-col='2' data-type='num'>
            {formatHeader(data.repName, data.repVersion, false)}
          </th>
          <th className='num sortable' data-col='3' data-type='num'>
            {formatHeader(data.targetName, data.targetVersion, data.targetRetired)}
          </th>
          <th className='num sortable' data-col='4' data-type='num' title='Score A - Score B'>
            Edge
          </th>
        </tr>
      </thead>
      <tbody>
        {shared.length === 0 ? (
          <tr><td colSpan={5} className='muted empty-state'>No shared opponents yet.</td></tr>
        ) : (
          shared.map(r => {
            const {opp, edge} = r;
            const a = opp.rep;
            const b = opp.target;
            const nA = a.wins + a.ties + a.losses;
            const nB = b.wins + b.ties + b.losses;
            const edgeStr = `${edge >= 0 ? '+' : ''}${edge.toFixed(1)}%`;
            const edgeCls = edge >= 3 ? 'yes' : (edge <= -3 ? 'no' : undefined);
            const activeCls = curOpp !== 'all' && opp.slug === curOpp
              ? 'opp-row active-opp'
              : 'opp-row';
            return (
              <tr
                className={activeCls}
                data-opp={opp.slug}
                title={`Click to filter Matches vs. ${opp.name}`}
              >
                <td data-val={opp.name}>
                  {fmt.renderAgentLink(opp.name, opp.href || undefined, true)}{' '}
                  <code className='muted'>{opp.version}</code>
                </td>
                <td className='num' data-val={opp.elo}>
                  {opp.elo} <span className='muted'>±{opp.ci}</span>
                </td>
                <td
                  className='num'
                  data-val={a.scorePct.toFixed(1)}
                  title={`${a.wins}–${a.ties}–${a.losses}`}
                >
                  {a.scorePct >= 50
                    ? <strong>{a.scorePct.toFixed(1)}%</strong>
                    : `${a.scorePct.toFixed(1)}%`}{' '}
                  <span className='muted'>({nA})</span>
                </td>
                <td
                  className='num'
                  data-val={b.scorePct.toFixed(1)}
                  title={`${b.wins}–${b.ties}–${b.losses}`}
                >
                  {b.scorePct >= 50
                    ? <strong>{b.scorePct.toFixed(1)}%</strong>
                    : `${b.scorePct.toFixed(1)}%`}{' '}
                  <span className='muted'>({nB})</span>
                </td>
                <td className='num' data-val={edge.toFixed(1)}>
                  {edgeCls ? <span className={edgeCls}>{edgeStr}</span> : edgeStr}
                </td>
              </tr>
            );
          })
        )}
      </tbody>
      {shared.length > 0 && (
        <tfoot>
          <tr className='h2h-mean-row'>
            <td colSpan={2}>Mean <span className='muted'>({shared.length} shared)</span></td>
            <td className='num'>{meanA.toFixed(1)}%</td>
            <td className='num'>{meanB.toFixed(1)}%</td>
            <td className='num'>{meanEdgeNode}</td>
          </tr>
        </tfoot>
      )}
    </>
  );

  const summaryHtml = String(
    <>
      {summaryParts.map((part, idx) => (
        <>
          {idx > 0 && <> <span className='muted'>·</span> </>}
          {part}
        </>
      ))}
    </>
  );
  return {tableInnerHtml, summaryHtml};
}
