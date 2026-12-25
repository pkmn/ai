import * as db from '../db';
import {RANKED_MAX_SE} from '../db/ladder-entries';
import * as build from '../static/build';
import * as fmt from '../static/ui/format';
import * as statsUi from '../static/ui/stats';
import * as util from '../static/util';

import {renderClientScript} from './bundle';
import {
  AgentComputeRow,
  AgentHrefResolver,
  ArenaData,
  ENDING_META,
  FamiliarityRow,
  HubVitals,
  LadderData,
  POOLS_BATCH_SIZE,
  PoolStrengthRow,
  PoolsBatchInfo,
  ProfilePoolMetrics,
  computeAgentFamiliarity,
  computePoolsAnalytics,
  formatDuration,
  formatPct,
  formatRelativeAge,
  formatSignedPct,
  ladderColor,
} from './stats/compute';

export {
  POOLS_BATCH_SIZE,
  computeAgentLadder,
  computeArena,
  computeHubVitals,
  computeLadder,
  summarizeBestVersionStreaks,
} from './stats/compute';
export type {
  AgentComputeRow,
  AgentHrefResolver,
  AgentLadderMetrics,
  ArenaData,
  BestVersionStreak,
  BestVersionStreaks,
  EndReasonCount,
  FamiliarityBucket,
  FamiliarityRow,
  HubVitals,
  IndividualTeam,
  LadderData,
  LadderSummary,
  LadderThroughputDay,
  PoolStrengthRow,
  PoolsBatchInfo,
  ProfilePoolMetrics,
  VersionStreakEntry,
} from './stats/compute';

const formatHours = fmt.formatHours;
const formatSignedBrier = fmt.formatSignedBrier;

export function computeProfilePoolSections(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  agentEntries: ReadonlyArray<{versionId: number; version: string}>;
  resolveHref?: AgentHrefResolver;
  nowSeconds: number;
}): Record<string, string> {
  const {db: database, agent, ladder, entries, agentEntries, resolveHref, nowSeconds} = opts;
  const pool: Record<string, string> = {all: ''};
  for (const e of agentEntries) pool[e.version] = '';
  if (ladder.team !== 'pools' || ladder.status === 'upcoming') return pool;

  const matches = database.getMatchMetrics({ladderId: ladder.id, includeWinHistory: false});
  if (matches.length === 0) return pool;

  const pools = computePoolsAnalytics({db: database, ladder, matches, entries, resolveHref});
  const idx = pools.poolStrength.findIndex(p => p.agentId === agent.id);
  const sharedPool: ProfilePoolMetrics = {
    ...(idx >= 0
      ? {
        poolStrength: pools.poolStrength[idx],
        poolRank: idx + 1,
        poolTotal: pools.poolStrength.length,
      }
      : {}),
    ...(pools.expectedOwnPercent !== undefined
      ? {expectedOwnPercent: pools.expectedOwnPercent}
      : {}),
    poolsPublic: pools.poolsPublic,
    ...(pools.poolsBatch ? {poolsBatch: pools.poolsBatch} : {}),
    generatedAt: nowSeconds,
  };

  const allFam = pools.familiarity.find(f => f.agentId === agent.id);
  const allNode = renderProfilePoolSection({
    ...sharedPool,
    ...(allFam ? {familiarity: allFam} : {}),
  });
  pool.all = allNode ? String(allNode) : '';

  for (const e of agentEntries) {
    const fam = computeAgentFamiliarity(
      agent,
      matches,
      entries,
      resolveHref,
      e.versionId,
      pools.expectedOwnPercent
    );
    const node = renderProfilePoolSection({...sharedPool, ...(fam ? {familiarity: fam} : {})});
    pool[e.version] = node ? String(node) : '';
  }
  return pool;
}

// ---------- TSX Renderers (Minimal, zero explanatory prose outside tooltips) ----------

export function renderHubVitals(data: HubVitals): util.Child {
  if (data.totalMatches === 0) return undefined;
  const cleanCls = data.cleanPercent >= 99 ? 'yes stats-vitals-clean' : 'warn stats-vitals-clean';
  return (
    <a href='/arena/stats/' className='stats-vitals subtle'>
      <span className='mm-summary-title'>Stats →</span>
      <span className='mm-summary-meta'>
        {`${data.avgPerDay7d.toFixed(1)}/day · ${formatDuration(data.avgMatchSeconds)} avg · ` +
          `${formatHours(data.totalWallSeconds)} compute · `}
        <span className={cleanCls}>{data.cleanPercent.toFixed(1)}%</span>
        {' clean'}
      </span>
    </a>
  );
}

function statsRowAttrs(
  row: {active?: boolean; best?: boolean; secondary?: boolean; provisional?: boolean},
  extra?: string
): {
  isActive: boolean;
  isBest: boolean;
  isRetired: boolean;
  isSecondary: boolean;
  isProvisional: boolean;
  boldName: boolean;
  className?: string;
  title?: string;
} {
  const isActive = row.active ?? true;
  const isBest = row.best ?? true;
  const isRetired = !isActive;
  const isSecondary = row.secondary ?? false;
  const isProvisional = isActive && (row.provisional ?? false);
  const classes: string[] = [];
  if (extra) classes.push(extra);
  if (isRetired) {
    classes.push('secondary', 'hide');
  } else {
    if (isProvisional) classes.push('provisional');
    if (isSecondary) classes.push('secondary');
  }
  return {
    isActive,
    isBest,
    isRetired,
    isSecondary,
    isProvisional,
    boldName: !isRetired && !isSecondary && !isProvisional,
    className: classes.length > 0 ? classes.join(' ') : undefined,
    title: isProvisional
      ? `Provisional (SE > ${RANKED_MAX_SE} Elo)`
      : undefined,
  };
}

function formatMixTargetTitle(expectedOwnPercent?: number): string {
  if (expectedOwnPercent === undefined) return 'Own / Opponent / Unknown match share';
  const expOwn = Math.round(expectedOwnPercent);
  const expUnk = Math.max(0, 100 - expOwn * 2);
  return `Own / Opponent / Unknown match share (target ${expOwn}/${expOwn}/${expUnk}%)`;
}

function renderFamiliarityTable(
  rows: readonly FamiliarityRow[],
  expectedOwnPercent?: number
): util.Child {
  const splitTitle = formatMixTargetTitle(expectedOwnPercent);
  const hasActive = rows.some(r => r.active ?? true);

  return (
    <div className='table-wrap'>
      <table className='standings-table stats-table'>
        <thead>
          <tr>
            <th className='sortable' data-col='0' data-type='str'>Agent</th>
            <th className='sortable' data-col='1' data-type='num' title={splitTitle}>Mix</th>
            <th
              className='num sortable'
              data-col='2'
              data-type='num'
              title="Matches with one team from this agent's own pool (hover for pilot vs. face)"
            >
              Own
            </th>
            <th
              className='num sortable'
              data-col='3'
              data-type='num'
              title="Matches with one team from the opponent's pool"
            >
              Opponent
            </th>
            <th
              className='num sortable'
              data-col='4'
              data-type='num'
              title='Matches with two neutral third-party teams'
            >
              Unknown
            </th>
            <th
              className='num sortable'
              data-col='5'
              data-type='num'
              title='Score difference: Own pool minus Opponent pool'
            >
              Edge Δ
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const attrs = statsRowAttrs(r);
            const nameNode = attrs.boldName ? <strong>{r.name}</strong> : r.name;
            const ownTitle = r.pilotOwnPercent !== undefined && r.faceOwnPercent !== undefined
              ? `Piloting own: ${r.pilotOwnPercent.toFixed(1)}% · ` +
                `Facing own: ${r.faceOwnPercent.toFixed(1)}%`
              : undefined;
            const edgeCls = r.edgeDelta === undefined
              ? 'num muted'
              : r.edgeDelta >= 10
                ? 'num hm-w2'
                : r.edgeDelta <= -10
                  ? 'num hm-l2'
                  : 'num';
            const splitText =
              `${Math.round(r.own.sharePercent)}/` +
              `${Math.round(r.opp.sharePercent)}/` +
              `${Math.round(r.unknown.sharePercent)}`;
            const rowSplitTitle = formatMixTargetTitle(r.expectedOwnPercent ?? expectedOwnPercent);
            return (
              <tr
                className={attrs.className}
                data-active={attrs.isActive ? 'true' : undefined}
                data-best={attrs.isBest ? 'true' : undefined}
                data-retired={attrs.isRetired ? 'true' : undefined}
                title={attrs.title}
              >
                <td data-val={`${r.name.toLowerCase()} ${r.version.toLowerCase()}`}>
                  {r.href ? <a href={r.href} className='subtle'>{nameNode}</a> : nameNode}
                  {' '}
                  <span className='agent-ver'>
                    <code className='muted'>{r.version}</code>
                    {attrs.isRetired ? (
                      <>
                        {' '}
                        <span className='muted'>(retired)</span>
                      </>
                    ) : undefined}
                  </span>
                </td>
                <td data-val={r.own.sharePercent.toFixed(2)}>
                  <div className='split-bar-cell' title={rowSplitTitle}>
                    <div className='split-bar'>
                      <span
                        className='split-own'
                        style={`width:${r.own.sharePercent.toFixed(1)}%`}
                        title={`Own: ${r.own.sharePercent.toFixed(1)}% (${r.own.matches})`}
                      />
                      <span
                        className='split-opp'
                        style={`width:${r.opp.sharePercent.toFixed(1)}%`}
                        title={`Opponent: ${r.opp.sharePercent.toFixed(1)}% (${r.opp.matches})`}
                      />
                      <span
                        className='split-unk'
                        style={`width:${r.unknown.sharePercent.toFixed(1)}%`}
                        title={
                          `Unknown: ${r.unknown.sharePercent.toFixed(1)}% (${r.unknown.matches})`
                        }
                      />
                    </div>
                    <span className='muted split-nums'>{splitText}</span>
                  </div>
                </td>
                <td
                  className='num'
                  data-val={r.own.scorePercent !== undefined ? r.own.scorePercent.toFixed(2) : ''}
                  title={ownTitle}
                >
                  <strong>{formatPct(r.own.scorePercent)}</strong>
                  <span className='sub'>{r.own.wins}–{r.own.ties}–{r.own.losses}</span>
                </td>
                <td
                  className='num'
                  data-val={r.opp.scorePercent !== undefined ? r.opp.scorePercent.toFixed(2) : ''}
                >
                  <strong>{formatPct(r.opp.scorePercent)}</strong>
                  <span className='sub'>{r.opp.wins}–{r.opp.ties}–{r.opp.losses}</span>
                </td>
                <td
                  className='num'
                  data-val={
                    r.unknown.scorePercent !== undefined ? r.unknown.scorePercent.toFixed(2) : ''
                  }
                >
                  <strong>{formatPct(r.unknown.scorePercent)}</strong>
                  <span className='sub'>{r.unknown.wins}–{r.unknown.ties}–{r.unknown.losses}</span>
                </td>
                <td
                  className={edgeCls}
                  data-val={r.edgeDelta !== undefined ? r.edgeDelta.toFixed(2) : ''}
                >
                  {formatSignedPct(r.edgeDelta)}
                </td>
              </tr>
            );
          })}
          <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
            <td colSpan={6} className='muted empty-state'>
              No matches recorded for this filter.
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function renderPoolStrengthTable(
  rows: readonly PoolStrengthRow[],
  poolsPublic: boolean,
  poolsBatch?: PoolsBatchInfo,
  generatedAt?: number
): util.Child {
  if (!poolsPublic && rows.length === 0) {
    const size = poolsBatch?.size ?? POOLS_BATCH_SIZE;
    const matches = poolsBatch?.matches ?? 0;
    const remaining = Math.max(1, size - (matches % size));
    return (
      <p className='muted empty-state'>
        Team pool stats batched while ladder is active · {remaining}/{size} matches remaining for
        {' '}first batch
      </p>
    );
  }
  const digits = poolsPublic ? 1 : 0;
  const remaining = poolsBatch ? poolsBatch.size - (poolsBatch.matches % poolsBatch.size) : 0;
  const updatedText = poolsBatch?.updatedAt !== undefined && generatedAt !== undefined
    ? `Updated ${formatRelativeAge(generatedAt, poolsBatch.updatedAt)} · ` +
      `${remaining}/${poolsBatch.size} matches until refresh`
    : undefined;
  const hasActive = rows.some(p => p.active ?? true);
  let activeRank = 0;

  return (
    <>
      <div className='table-wrap'>
        <table className='standings-table stats-table'>
          <thead>
            <tr>
              <th className='num sortable' data-col='0' data-type='num' data-asc='1'>#</th>
              <th className='sortable' data-col='1' data-type='str'>Pool</th>
              <th
                className='num sortable'
                data-col='2'
                data-type='num'
                title="Game win rate when piloted by third-party agents (excludes author's matches)"
              >
                Neutral
              </th>
              <th
                className='num sortable'
                data-col='3'
                data-type='num'
                title={
                  poolsPublic
                    ? '2-game mirror matchups won vs. lost by this pool ' +
                      '(2–0 or 1.5–0.5 vs. 0–2 or 0.5–1.5)'
                    : 'Net 2-game mirror win margin (2–0 or 1.5–0.5 wins minus losses per match)'
                }
              >
                Wins
              </th>
              <th
                className='num sortable'
                data-col='4'
                data-type='num'
                title="Game win rate when piloted by the pool's own author"
              >
                Author
              </th>
              <th
                className='num sortable'
                data-col='5'
                data-type='num'
                title={
                  "Author piloting synergy: Author score minus Elo expectation, minus the pool's " +
                  'neutral edge (positive = author pilots its own teams better than neutral agents)'
                }
              >
                Author Δ
              </th>
              {poolsPublic && (
                <th
                  className='num sortable'
                  data-col='6'
                  data-type='num'
                  title='Total games dealt from this project pool'
                >
                  Games
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map(p => {
              const hasTeams = poolsPublic && p.teams !== undefined && p.teams.length > 0;
              const attrs = statsRowAttrs(p, hasTeams ? 'battle-row pool-row' : undefined);
              const rank = attrs.isActive ? ++activeRank : undefined;
              const nameNode = attrs.boldName ? <strong>{p.name}</strong> : p.name;
              const deltaCls = p.authorDelta === undefined
                ? 'num muted'
                : p.authorDelta >= 2
                  ? 'num hm-w2'
                  : p.authorDelta <= -2
                    ? 'num hm-l2'
                    : 'num';
              const winsCls = poolsPublic
                ? 'num'
                : p.netWinPercent === undefined
                  ? 'num muted'
                  : p.netWinPercent >= 5
                    ? 'num hm-w2'
                    : p.netWinPercent <= -5
                      ? 'num hm-l2'
                      : 'num';
              const winsSortVal = poolsPublic
                ? String((p.mirrorWins ?? 0) - (p.mirrorLosses ?? 0))
                : p.netWinPercent !== undefined
                  ? String(p.netWinPercent)
                  : '';
              return (
                <>
                  <tr
                    className={attrs.className}
                    data-active={attrs.isActive ? 'true' : undefined}
                    data-best={attrs.isBest ? 'true' : undefined}
                    data-retired={attrs.isRetired ? 'true' : undefined}
                    data-pool-id={hasTeams ? String(p.agentId) : undefined}
                    tabIndex={hasTeams ? 0 : undefined}
                    aria-expanded={hasTeams ? 'false' : undefined}
                    title={attrs.title}
                  >
                    {rank !== undefined ? (
                      <td className='num' data-val={String(rank)}><strong>{rank}</strong></td>
                    ) : (
                      <td className='num muted' data-val=''>—</td>
                    )}
                    <td data-val={p.name.toLowerCase()}>
                      {hasTeams && (
                        <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
                      )}
                      {p.href ? <a href={p.href} className='subtle'>{nameNode}</a> : nameNode}
                      {attrs.isRetired ? (
                        <>
                          {' '}
                          <span className='muted'>(retired)</span>
                        </>
                      ) : undefined}
                    </td>
                    <td
                      className='num'
                      data-val={p.neutralPercent !== undefined ? p.neutralPercent.toFixed(2) : ''}
                    >
                      <strong>{formatPct(p.neutralPercent, digits)}</strong>
                    </td>
                    <td className={winsCls} data-val={winsSortVal}>
                      {poolsPublic
                        ? `${p.mirrorWins ?? 0}–${p.mirrorLosses ?? 0}`
                        : formatSignedPct(p.netWinPercent, 0)}
                    </td>
                    <td
                      className='num'
                      data-val={p.authorPercent !== undefined ? p.authorPercent.toFixed(2) : ''}
                    >
                      {formatPct(p.authorPercent, digits)}
                    </td>
                    <td
                      className={deltaCls}
                      data-val={p.authorDelta !== undefined ? p.authorDelta.toFixed(2) : ''}
                    >
                      {formatSignedPct(p.authorDelta, digits)}
                    </td>
                    {poolsPublic && (
                      <td className='num muted' data-val={String(p.games ?? 0)}>
                        {(p.games ?? 0).toLocaleString('en-US')}
                      </td>
                    )}
                  </tr>
                  {hasTeams && p.teams && (
                    <tr className='battle-detail-row hide' data-pool-detail={String(p.agentId)}>
                      <td colSpan={7}>
                        <div className='pool-teams-list'>
                          {p.teams.map(t => {
                            const sprites = util.renderSpeciesMinisprites(t.species) ?? (
                              <span className='party-minisprites' />
                            );
                            const teamKey = `${p.agentId}:${t.teamIndex}`;
                            return (
                              <div className='pool-team-item'>
                                <span className='pool-team-idx'>#{t.teamIndex}</span>
                                {t.paste ? (
                                  <button
                                    type='button'
                                    className='pool-team-btn'
                                    data-pool-team={teamKey}
                                    aria-expanded='false'
                                    title={`View Team #${t.teamIndex} export`}
                                  >
                                    {sprites}
                                  </button>
                                ) : sprites}
                                <strong className='pool-team-pct num'>
                                  {formatPct(t.neutralPercent)}
                                </strong>
                                <span className='pool-team-meta muted'>
                                  ({t.mirrorWins}–{t.mirrorLosses} · {t.games} games)
                                </span>
                              </div>
                            );
                          })}
                        </div>
                        {p.teams.map(t => t.paste ? (
                          <div
                            className='pool-team-paste hide'
                            data-pool-paste={`${p.agentId}:${t.teamIndex}`}
                          >
                            <div className='pool-team-paste-head'>
                              <span className='muted'>
                                <strong>{p.name}</strong> · Team #{t.teamIndex}
                              </span>
                              <button type='button' className='pool-paste-copy'>Copy</button>
                            </div>
                            <pre>{t.paste}</pre>
                          </div>
                        ) : undefined)}
                      </td>
                    </tr>
                  )}
                </>
              );
            })}
            <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
              <td colSpan={poolsPublic ? 7 : 6} className='muted empty-state'>
                No team pools recorded for this filter.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {updatedText && <p className='muted pool-batch-note'>{updatedText}</p>}
    </>
  );
}

function renderLadderRuntimeTable(agents: readonly AgentComputeRow[]): util.Child {
  const hasPreview = agents.some(a => a.teamPreviewMillis !== undefined);
  const hasBrier = agents.some(a => a.brier !== undefined);
  const hasBrierDelta = agents.some(a => a.brierDelta !== undefined);
  const hasActive = agents.some(a => a.active ?? true);
  let col = 0;
  const cAgent = col++;
  const cWall = col++;
  const cShare = col++;
  const cThink = col++;
  const cPreview = hasPreview ? col++ : -1;
  const cTurn = col++;
  const cTurns = col++;
  const cDecisive = col++;
  const cBrier = hasBrier ? col++ : -1;
  const cBrierDelta = hasBrierDelta ? col++ : -1;
  const cClean = col;
  return (
    <div className='table-wrap'>
      <table className='standings-table stats-table'>
        <thead>
          <tr>
            <th className='sortable' data-col={String(cAgent)} data-type='str'>Agent</th>
            <th
              className='num sortable'
              data-col={String(cWall)}
              data-type='num'
              title='Total wall-clock time of matches played on this ladder'
            >
              Wall
            </th>
            <th
              className='num sortable'
              data-col={String(cShare)}
              data-type='num'
              title='Share of agent-match wall time on this ladder'
            >
              Share
            </th>
            <th
              className='num sortable'
              data-col={String(cThink)}
              data-type='num'
              title='Self think time as a share of match wall time'
            >
              Think
            </th>
            {hasPreview && (
              <th
                className='num sortable'
                data-col={String(cPreview)}
                data-type='num'
                data-asc='1'
                title='Mean team preview latency'
              >
                Preview
              </th>
            )}
            <th
              className='num sortable'
              data-col={String(cTurn)}
              data-type='num'
              data-asc='1'
              title='Mean turn decision latency'
            >
              Turn
            </th>
            <th
              className='num sortable'
              data-col={String(cTurns)}
              data-type='num'
              title='Average turns per game'
            >
              Turns
            </th>
            <th
              className='num sortable'
              data-col={String(cDecisive)}
              data-type='num'
              title='Share of matches with a decisive winner'
            >
              Decisive
            </th>
            {hasBrier && (
              <th
                className='num sortable'
                data-col={String(cBrier)}
                data-type='num'
                data-asc='1'
                title='Mean per-game win-probability Brier score (lower is better)'
              >
                Brier
              </th>
            )}
            {hasBrierDelta && (
              <th
                className='num sortable'
                data-col={String(cBrierDelta)}
                data-type='num'
                data-asc='1'
                title={
                  'Graph-adjusted head-to-head Brier difference vs. field on shared turns ' +
                  '(negative is better)'
                }
              >
                ΔBrier
              </th>
            )}
            <th
              className='num sortable'
              data-col={String(cClean)}
              data-type='num'
              title='Clean games without timeout, crash, OOM, or invalid choice'
            >
              Clean
            </th>
          </tr>
        </thead>
        <tbody>
          {agents.map(a => {
            const attrs = statsRowAttrs(a);
            const nameNode = attrs.boldName ? <strong>{a.name}</strong> : a.name;
            return (
              <tr
                className={attrs.className}
                data-active={attrs.isActive ? 'true' : undefined}
                data-best={attrs.isBest ? 'true' : undefined}
                data-retired={attrs.isRetired ? 'true' : undefined}
                title={attrs.title}
              >
                <td data-val={`${a.name.toLowerCase()} ${a.version.toLowerCase()}`}>
                  {a.href ? <a href={a.href} className='subtle'>{nameNode}</a> : nameNode}
                  {' '}
                  <span className='agent-ver'>
                    <code className='muted'>{a.version}</code>
                    {attrs.isRetired ? (
                      <>
                        {' '}
                        <span className='muted'>(retired)</span>
                      </>
                    ) : undefined}
                  </span>
                </td>
                <td className='num' data-val={a.wallSeconds.toFixed(2)}>
                  <strong>{formatHours(a.wallSeconds)}</strong>
                </td>
                <td className='num' data-val={a.sharePercent.toFixed(2)}>
                  {a.sharePercent.toFixed(1)}%
                </td>
                <td
                  className='num'
                  data-val={a.thinkPercent.toFixed(2)}
                  title={formatHours(a.thinkSeconds)}
                >
                  {Math.round(a.thinkPercent)}%
                </td>
                {hasPreview && (
                  <td
                    className='num muted'
                    data-val={a.teamPreviewMillis !== undefined ? String(a.teamPreviewMillis) : ''}
                  >
                    {a.teamPreviewMillis !== undefined ? `${a.teamPreviewMillis}ms` : '—'}
                  </td>
                )}
                <td className='num' data-val={String(a.meanTurnMillis)}>{a.meanTurnMillis}ms</td>
                <td className='num' data-val={a.avgTurns.toFixed(2)}>{a.avgTurns.toFixed(1)}</td>
                <td className='num' data-val={a.decisivePercent.toFixed(2)}>
                  {Math.round(a.decisivePercent)}%
                </td>
                {hasBrier && (
                  <td className='num' data-val={a.brier !== undefined ? a.brier.toFixed(4) : ''}>
                    {a.brier !== undefined ? a.brier.toFixed(3) : <span className='muted'>—</span>}
                  </td>
                )}
                {hasBrierDelta && (
                  <td
                    className='num'
                    data-val={a.brierDelta !== undefined ? a.brierDelta.toFixed(4) : ''}
                  >
                    {a.brierDelta !== undefined
                      ? formatSignedBrier(a.brierDelta)
                      : <span className='muted'>—</span>}
                  </td>
                )}
                <td
                  className={`num ${a.cleanPercent >= 99 ? 'yes' : 'warn'}`}
                  data-val={a.cleanPercent.toFixed(2)}
                >
                  {a.cleanPercent.toFixed(1)}%
                </td>
              </tr>
            );
          })}
          <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
            <td colSpan={col + 1} className='muted empty-state'>
              No matches recorded for this filter.
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function renderLadderRecordsPane(
  records: readonly statsUi.AgentRecordRow[],
  highlights: readonly statsUi.MatchRecordHighlight[]
): util.Child {
  const hasActive = records.some(r => r.active ?? true);
  return (
    <div className='records-stack'>
      {highlights.length > 0 && (
        <div className='table-wrap'>
          <table className='standings-table'>
            <thead>
              <tr>
                <th>Record</th>
                <th className='num'>Value</th>
                <th>Match / Pair</th>
                <th className='num records-hide-sm'>Date</th>
              </tr>
            </thead>
            <tbody>
              {statsUi.renderMatchRecordsRowsNode({highlights})}
            </tbody>
          </table>
        </div>
      )}

      <div className='table-wrap'>
        <table className='standings-table stats-table'>
          <thead>
            <tr>
              <th className='sortable' data-col='0' data-type='str'>Agent</th>
              <th
                className='num sortable'
                data-col='1'
                data-type='num'
                title='Peak non-provisional MAP Elo across versions'
              >
                Peak Elo
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='2'
                data-type='num'
                data-asc='1'
                title='Best official non-provisional rank achieved'
              >
                Best #
              </th>
              <th
                className='num sortable'
                data-col='3'
                data-type='num'
                title='Longest continuous time held at #1 across versions'
              >
                #1 Reign
              </th>
              <th
                className='num sortable'
                data-col='4'
                data-type='num'
                title='Longest consecutive unbeaten streak (W or T)'
              >
                Unbeaten
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='5'
                data-type='num'
                title='Longest consecutive winless streak (L or T)'
              >
                Winless
              </th>
              <th
                className='num sortable'
                data-col='6'
                data-type='num'
                title='Longest consecutive outright win streak'
              >
                Win
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='7'
                data-type='num'
                title='Longest consecutive outright loss streak'
              >
                Loss
              </th>
            </tr>
          </thead>
          <tbody>
            {statsUi.renderAgentRecordRowsNode({
              rows: records,
              sortKey: 'peakElo',
              sortDir: -1,
              omitEmptyRow: true,
            })}
            <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
              <td colSpan={8} className='muted empty-state'>
                No records for this filter.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function renderLadderSection(data: LadderData): util.Child {
  if (data.summary.matches === 0) return undefined;
  const s = data.summary;
  const isPools = data.teamMode === 'pools' &&
    ((data.familiarity?.length ?? 0) > 0 || (data.poolStrength?.length ?? 0) > 0);
  const summaryBits = [
    `${s.avgPerDay7d.toFixed(1)}/day`,
    `${formatDuration(s.avgMatchSeconds)} avg`,
    `${s.decisivePercent.toFixed(0)}% decisive`,
    `${formatHours(s.wallSeconds)} (${s.arenaSharePercent.toFixed(0)}%)`,
  ].join(' · ');

  return (
    <section id='stats'>
      <details id='ladder-stats' className='mm-disclosure stats-disclosure'>
        <summary>
          <span className='mm-summary-title'>
            <span className='mm-disclosure-arrow' aria-hidden='true'>{'\u25b8'}</span>
            Stats
          </span>
          <span className='mm-summary-meta'>{summaryBits}</span>
        </summary>
        <div className='mm-disclosure-body stats-disclosure-body'>
          <div className='stats-mini-grid'>
            <div
              className='stats-mini-cell'
              title='7-day daily average and matches completed in the last 24h'
            >
              <span className='muted'>Matches / Day</span>
              <strong>{s.avgPerDay7d.toFixed(1)}</strong>
              <span className='muted'>· {s.matches24h} / 24h</span>
            </div>
            <div
              className='stats-mini-cell'
              title={
                `Median ${formatDuration(s.medianMatchSeconds)} · ` +
                `p95 ${formatDuration(s.p95MatchSeconds)}`
              }
            >
              <span className='muted'>Avg Match</span>
              <strong>{formatDuration(s.avgMatchSeconds)}</strong>
              <span className='muted'>· {s.avgTurns.toFixed(1)} turns</span>
            </div>
            <div
              className='stats-mini-cell'
              title={s.teamMode === 'byot'
                ? 'Share of series matches with a decisive winner'
                : 'Share of 2-game matches with a decisive winner (not 1–1 split)'}
            >
              <span className='muted'>Decisive</span>
              <strong>{s.decisivePercent.toFixed(1)}%</strong>
            </div>
            <div
              className='stats-mini-cell'
              title='Total wall-clock hours and share of Arena compute'
            >
              <span className='muted'>Wall-Clock</span>
              <strong>{formatHours(s.wallSeconds)}</strong>
              <span className='muted'>({s.arenaSharePercent.toFixed(1)}%)</span>
            </div>
          </div>

          <nav className='subnav stats-subnav' aria-label='Ladder stats view'>
            <ul>
              {isPools ? (
                <>
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-fam' value='fam' checked />
                    <label htmlFor='ls-fam'>Familiarity</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-pools' value='pools' />
                    <label htmlFor='ls-pools'>Team Pools</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-run' value='run' />
                    <label htmlFor='ls-run'>Runtime</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-records' value='records' />
                    <label htmlFor='ls-records'>Records</label>
                  </li>
                </>
              ) : (
                <>
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-run' value='run' checked />
                    <label htmlFor='ls-run'>Runtime</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-records' value='records' />
                    <label htmlFor='ls-records'>Records</label>
                  </li>
                </>
              )}
            </ul>
          </nav>

          {isPools && (
            <>
              <div data-stats-pane='fam'>
                {renderFamiliarityTable(data.familiarity ?? [], data.expectedOwnPercent)}
              </div>
              <div data-stats-pane='pools' className='hide'>
                {renderPoolStrengthTable(
                  data.poolStrength ?? [],
                  data.poolsPublic,
                  data.poolsBatch,
                  data.generatedAt
                )}
              </div>
            </>
          )}
          <div data-stats-pane='run' className={isPools ? 'hide' : undefined}>
            {renderLadderRuntimeTable(data.agents)}
          </div>
          <div data-stats-pane='records' className='hide'>
            {renderLadderRecordsPane(data.records, data.highlights)}
          </div>
          {renderClientScript('client-ladder-stats')}
        </div>
      </details>
    </section>
  );
}

export function renderProfilePoolSection(metrics: ProfilePoolMetrics | undefined): util.Child {
  const f = metrics?.familiarity;
  const p = metrics?.poolStrength;
  const batch = metrics?.poolsBatch;
  const isPendingBatch = !p && batch !== undefined && batch.updatedAt === undefined;
  if (!f && !p && !isPendingBatch) return undefined;
  const poolsPublic = metrics?.poolsPublic ?? (p?.games !== undefined);
  const digits = poolsPublic ? 1 : 0;
  const rowExpOwn = f?.expectedOwnPercent ?? metrics?.expectedOwnPercent;
  const expOwn = rowExpOwn !== undefined ? Math.round(rowExpOwn) : undefined;
  const expUnk = expOwn !== undefined ? Math.max(0, 100 - expOwn * 2) : undefined;
  const famTitle = expOwn !== undefined
    ? `Expected Own/Opponent/Unknown: ${expOwn}/${expOwn}/${expUnk}%`
    : undefined;
  const remaining = batch ? batch.size - (batch.matches % batch.size) : 0;
  const poolHeaderRight = poolsPublic && p
    ? `${(p.games ?? 0).toLocaleString('en-US')} games`
    : batch?.updatedAt !== undefined && metrics?.generatedAt !== undefined
      ? `Updated ${formatRelativeAge(metrics.generatedAt, batch.updatedAt)}`
      : batch
        ? `${batch.matches}/${batch.size} matches`
        : '';
  const poolHeaderTitle = poolsPublic
    ? 'Total games dealt from this project pool across all pilots'
    : batch?.updatedAt !== undefined
      ? `${remaining}/${batch.size} matches until next refresh`
      : batch
        ? `Team pool stats refresh in ${batch.size}-match batches while active`
        : undefined;

  return (
    <div className='profile-pool-grid'>
      {f && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th title={famTitle}>
                    Familiarity
                  </th>
                  <th className='num'>Share</th>
                  <th className='num'>W–T–L</th>
                  <th className='num'>Score</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  title={
                    f.pilotOwnPercent !== undefined && f.faceOwnPercent !== undefined
                      ? `Piloting own: ${f.pilotOwnPercent.toFixed(1)}% · ` +
                        `Facing own: ${f.faceOwnPercent.toFixed(1)}%`
                      : undefined
                  }
                >
                  <td><strong>Own</strong></td>
                  <td className='num muted'>{f.own.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.own.wins}–{f.own.ties}–{f.own.losses}</td>
                  <td className='num'>{formatPct(f.own.scorePercent)}</td>
                </tr>
                <tr>
                  <td><strong>Opponent</strong></td>
                  <td className='num muted'>{f.opp.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.opp.wins}–{f.opp.ties}–{f.opp.losses}</td>
                  <td className='num'>{formatPct(f.opp.scorePercent)}</td>
                </tr>
                <tr>
                  <td><strong>Unknown</strong></td>
                  <td className='num muted'>{f.unknown.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.unknown.wins}–{f.unknown.ties}–{f.unknown.losses}</td>
                  <td className='num'>{formatPct(f.unknown.scorePercent)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
      {(p || isPendingBatch) && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th>Pool</th>
                  <th className='num muted pool-games-th' title={poolHeaderTitle}>
                    {poolHeaderRight}
                  </th>
                </tr>
              </thead>
              <tbody>
                {p ? (
                  <>
                    <tr
                      title={
                        poolsPublic && p.neutralGames !== undefined
                          ? `Game win rate under third-party pilots (${p.neutralGames} games, ` +
                            'excludes author\'s own matches)'
                          : 'Game win rate under third-party pilots ' +
                            '(excludes author\'s own matches)'
                      }
                    >
                      <td><strong>Neutral</strong></td>
                      <td className='num'>
                        {formatPct(p.neutralPercent, digits)}{' '}
                        {metrics?.poolRank !== undefined && metrics.poolTotal !== undefined && (
                          <span className='muted'>(#{metrics.poolRank}/{metrics.poolTotal})</span>
                        )}
                      </td>
                    </tr>
                    <tr
                      title={
                        poolsPublic
                          ? '2-game mirror matchups won vs. lost by this pool ' +
                            '(2–0 or 1.5–0.5 vs. 0–2 or 0.5–1.5)'
                          : 'Net 2-game mirror win margin ' +
                            '(2–0 or 1.5–0.5 wins minus losses per match)'
                      }
                    >
                      <td><strong>Wins</strong></td>
                      <td className='num'>
                        {poolsPublic
                          ? `${p.mirrorWins ?? 0}–${p.mirrorLosses ?? 0}`
                          : formatSignedPct(p.netWinPercent, 0)}
                      </td>
                    </tr>
                    <tr
                      title={
                        poolsPublic && p.authorGames !== undefined
                          ? 'Game win rate when piloted by this project\'s own agent ' +
                            `(${p.authorGames} games); delta is Author score minus Elo ` +
                            'expectation minus the pool\'s neutral edge'
                          : 'Game win rate when piloted by this project\'s own agent; ' +
                            'delta is Author score minus Elo expectation minus the pool\'s ' +
                            'neutral edge'
                      }
                    >
                      <td><strong>Author</strong></td>
                      <td className='num'>
                        {formatPct(p.authorPercent, digits)}
                        {p.authorDelta !== undefined && (
                          <>
                            {' '}
                            <span className='muted'>
                              ({formatSignedPct(p.authorDelta, digits)})
                            </span>
                          </>
                        )}
                      </td>
                    </tr>
                  </>
                ) : (
                  <tr>
                    <td colSpan={2} className='muted pool-pending-cell'>
                      Released every {batch?.size ?? POOLS_BATCH_SIZE} matches
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Dedicated /arena/stats/ Page ----------

export function renderArenaPage(opts: {
  data: ArenaData;
  renderer: build.Renderer;
  style: string;
  liveTournament?: db.TournamentRow;
  restarting?: boolean;
}): string {
  const {data, renderer, style, liveTournament, restarting} = opts;
  const clientPayload: statsUi.ArenaStatsPayload = {
    rankedMaxSe: RANKED_MAX_SE,
    ladders: data.ladders.map((l, idx) => ({
      slot: l.slot,
      name: l.slot.toUpperCase(),
      color: ladderColor(l.slot, idx),
    })),
    daily: data.daily,
    agentsByScope: data.agentsByScope,
    recordsByScope: data.recordsByScope,
    highlightsByScope: data.highlightsByScope,
  };
  const safeJson = util.safeJson(clientPayload);

  const endingColor = (reason: string) =>
    ENDING_META.find(e => e.reason === reason)?.color ?? 'rgb(var(--fg-base) / 35%)';

  const content = String(
    <>
      <section id='overview'>
        <div className='stats-kpi-grid'>
          <div
            className='stats-kpi-card'
            title='24h matches · 7-day daily average · all-time total'
          >
            <div className='muted stats-kpi-label'>Matches / Day</div>
            <div className='stats-kpi-val num'>{data.avgPerDay7d.toFixed(1)}</div>
            <div className='muted stats-kpi-sub'>
              {data.matches24h.toLocaleString('en-US')} / 24h ·{' '}
              {data.totalMatches.toLocaleString('en-US')} total
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Average, median, and 95th percentile match wall-clock duration'
          >
            <div className='muted stats-kpi-label'>Avg Match</div>
            <div className='stats-kpi-val num'>{formatDuration(data.avgMatchSeconds)}</div>
            <div className='muted stats-kpi-sub'>
              p50 {formatDuration(data.medianMatchSeconds)} · p95{' '}
              {formatDuration(data.p95MatchSeconds)}
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Total Arena compute time and 7-day active utilization'
          >
            <div className='muted stats-kpi-label'>Wall-Clock</div>
            <div className='stats-kpi-val num'>{formatHours(data.totalWallSeconds)}</div>
            <div className='muted stats-kpi-sub'>
              {data.runnerActivePercent7d.toFixed(1)}% active (7d)
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Games completed without timeout, crash, OOM, or invalid choice'
          >
            <div className='muted stats-kpi-label'>Clean Games</div>
            <div className={`stats-kpi-val num ${data.cleanPercent >= 99 ? 'yes' : 'warn'}`}>
              {data.cleanPercent.toFixed(1)}%
            </div>
            <div className='muted stats-kpi-sub'>
              {data.totalGames.toLocaleString('en-US')} games ·{' '}
              {data.totalTurns.toLocaleString('en-US')} turns
            </div>
          </div>
        </div>
      </section>

      <section id='throughput'>
        <div className='section-head'>
          <h2><a href='#throughput' className='subtle'>Throughput</a></h2>
          <div className='stats-controls'>
            <nav className='inline-nav' aria-label='Throughput metric'>
              <ul>
                <li>
                  <input type='radio' name='tp-metric' id='tp-matches' value='matches' checked />
                  <label htmlFor='tp-matches'>Matches</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-metric' id='tp-hours' value='hours' />
                  <label htmlFor='tp-hours'>Wall Hours</label>
                </li>
              </ul>
            </nav>
            <span className='muted' aria-hidden='true'>·</span>
            <nav className='inline-nav' aria-label='Throughput range'>
              <ul>
                <li>
                  <input type='radio' name='tp-range' id='tp-14' value='14' />
                  <label htmlFor='tp-14'>14d</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-range' id='tp-30' value='30' checked />
                  <label htmlFor='tp-30'>30d</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-range' id='tp-90' value='90' />
                  <label htmlFor='tp-90'>90d</label>
                </li>
              </ul>
            </nav>
          </div>
        </div>
        <div className='stats-legend'>
          {data.ladders.map((l, idx) => (
            <span className='stats-legend-item'>
              <i className='swatch' style={`background:${ladderColor(l.slot, idx)}`} />
              <tt>{l.slot.toUpperCase()}</tt>
            </span>
          ))}
        </div>
        <figure className='chart' id='throughput-svg'>
          {statsUi.renderThroughputChartNode({
            daily: clientPayload.daily,
            ladders: clientPayload.ladders,
            metric: 'matches',
            range: 30,
          }).node}
        </figure>
      </section>

      <section id='ladders'>
        <h2><a href='#ladders' className='subtle'>Ladders</a></h2>
        <div className='table-wrap'>
          <table className='standings-table stats-table' id='stats-ladders-table'>
            <thead>
              <tr>
                <th className='sortable' data-col='0' data-type='num' data-asc='1'>Ladder</th>
                <th className='num sortable' data-col='1' data-type='num'>Matches</th>
                <th
                  className='num sortable'
                  data-col='2'
                  data-type='num'
                  title='Matches completed in last 24h'
                >
                  24h
                </th>
                <th
                  className='num sortable'
                  data-col='3'
                  data-type='num'
                  title='7-day rolling matches per day'
                >
                  7d/d
                </th>
                <th
                  className='num sortable'
                  data-col='4'
                  data-type='num'
                  title='Average match duration'
                >
                  Avg
                </th>
                <th
                  className='num sortable'
                  data-col='5'
                  data-type='num'
                  title='Average turns per game'
                >
                  Turns
                </th>
                <th
                  className='num sortable'
                  data-col='6'
                  data-type='num'
                  title='Share of matches with a decisive winner'
                >
                  Decisive
                </th>
                <th
                  className='num sortable'
                  data-col='7'
                  data-type='num'
                  title='Total wall-clock time and share of Arena compute'
                >
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-col='8'
                  data-type='num'
                  title='Games ending cleanly without faults'
                >
                  Clean
                </th>
              </tr>
            </thead>
            <tbody>
              {data.ladders.map((l, idx) => {
                const slotIdx = db.ALL_SLOTS.indexOf(l.slot);
                const slotOrder = slotIdx >= 0 ? slotIdx : db.ALL_SLOTS.length + idx;
                return (
                  <tr>
                    <td data-val={String(slotOrder)}>
                      <i className='swatch' style={`background:${ladderColor(l.slot, idx)}`} />
                      <a href={l.href} className='subtle'>
                        <strong><tt>{l.slot.toUpperCase()}</tt></strong>
                      </a>
                    </td>
                    <td className='num' data-val={String(l.matches)}>
                      {l.matches.toLocaleString('en-US')}
                    </td>
                    <td className='num' data-val={String(l.matches24h)}>
                      <strong>{l.matches24h.toLocaleString('en-US')}</strong>
                    </td>
                    <td className='num' data-val={l.avgPerDay7d.toFixed(2)}>
                      {l.avgPerDay7d.toFixed(1)}
                    </td>
                    <td className='num' data-val={l.avgMatchSeconds.toFixed(2)}>
                      {formatDuration(l.avgMatchSeconds)}
                    </td>
                    <td className='num' data-val={l.avgTurns.toFixed(2)}>
                      {l.avgTurns.toFixed(1)}
                    </td>
                    <td className='num' data-val={l.decisivePercent.toFixed(2)}>
                      {l.decisivePercent.toFixed(1)}%
                    </td>
                    <td className='num' data-val={l.wallSeconds.toFixed(2)}>
                      <strong>{formatHours(l.wallSeconds)}</strong>{' '}
                      <span className='muted'>({l.arenaSharePercent.toFixed(1)}%)</span>
                    </td>
                    <td
                      className={`num ${l.cleanPercent >= 99 ? 'yes' : 'warn'}`}
                      data-val={l.cleanPercent.toFixed(2)}
                    >
                      {l.cleanPercent.toFixed(1)}%
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {data.endings.length > 0 && (
        <section id='endings'>
          <h2><a href='#endings' className='subtle'>Endings</a></h2>
          <div className='endings-bar' role='img' aria-label='Game endings distribution'>
            {data.endings.map(e => (
              <span
                style={
                  `width:${Math.max(e.percent, 0.5).toFixed(2)}%;` +
                  `background:${endingColor(e.reason)}`
                }
                title={`${e.label}: ${e.count.toLocaleString('en-US')} (${e.percent.toFixed(2)}%)`}
              />
            ))}
          </div>
          <div className='stats-legend'>
            {data.endings.map(e => (
              <span className='stats-legend-item'>
                <i className='swatch' style={`background:${endingColor(e.reason)}`} />
                <strong>{e.label}</strong>{' '}
                <span className='muted num'>
                  {e.count.toLocaleString('en-US')} ({e.percent.toFixed(1)}%)
                </span>
              </span>
            ))}
          </div>
        </section>
      )}

      <section id='agents'>
        <div className='stats-scope-bar'>
          <nav className='inline-nav' aria-label='Agent stats ladder filter'>
            <ul>
              <li>
                <input type='radio' name='agent-scope' id='as-all' value='all' checked />
                <label htmlFor='as-all'>All</label>
              </li>
              {data.ladders.map(l => (
                <>
                  {' — '}
                  <li>
                    <input
                      type='radio'
                      name='agent-scope'
                      id={`as-${l.slot}`}
                      value={l.slot}
                    />
                    <label htmlFor={`as-${l.slot}`}>{l.slot.toUpperCase()}</label>
                  </li>
                </>
              ))}
            </ul>
          </nav>
          <nav className='inline-nav' aria-label='Agent stats view'>
            <ul>
              <li>
                <input type='radio' name='agent-view' id='av-compute' value='compute' checked />
                <label htmlFor='av-compute'>Compute</label>
              </li>
              {' — '}
              <li>
                <input type='radio' name='agent-view' id='av-records' value='records' />
                <label htmlFor='av-records'>Records</label>
              </li>
            </ul>
          </nav>
        </div>
        <h2><a href='#agents' className='subtle'>Agents</a></h2>
        <figure
          className='chart hide'
          id='scatter-svg'
          title={
            'Elo vs. mean turn latency (log scale); dot area scales with wall-clock time; ' +
            'dashed line marks Pareto frontier'
          }
        />
        <div className='table-wrap' id='stats-agents-compute'>
          <table className='standings-table stats-table'>
            <thead>
              <tr>
                <th className='sortable' data-sort='name'>Agent</th>
                <th
                  className='num sortable'
                  data-sort='elo'
                  title='MAP Elo ± 95% CI (highest-Elo ladder under All)'
                >
                  Elo
                </th>
                <th className='num sortable' data-sort='matches'>
                  Matches
                </th>
                <th className='num sortable' data-sort='wallSeconds'>
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-sort='thinkSeconds'
                  title='Active think time (excluding opponent turns)'
                >
                  Think
                </th>
                <th
                  className='num sortable'
                  data-sort='meanTurnMillis'
                  title='Mean turn decision latency'
                >
                  Turn
                </th>
                <th className='num sortable' data-sort='avgTurns' title='Average turns per game'>
                  Turns
                </th>
                <th
                  className='num sortable'
                  data-sort='brier'
                  title='Mean per-game win-probability Brier score (lower is better)'
                >
                  Brier
                </th>
                <th
                  className='num sortable'
                  data-sort='brierDelta'
                  title={
                    'Graph-adjusted head-to-head Brier difference vs. field on shared turns ' +
                    '(negative is better)'
                  }
                >
                  ΔBrier
                </th>
                <th
                  className='num sortable'
                  data-sort='cleanPercent'
                  title='Clean games without faults'
                >
                  Clean
                </th>
              </tr>
            </thead>
            <tbody id='stats-agents-body'>
              {statsUi.renderStatsAgentRowsNode({
                rows: clientPayload.agentsByScope.all ?? [],
                sortKey: 'elo',
                sortDir: -1,
                rankedMaxSe: RANKED_MAX_SE,
              })}
            </tbody>
          </table>
        </div>
        <div className='records-stack hide' id='records'>
          <div
            className={(clientPayload.highlightsByScope.all?.length ?? 0) > 0
              ? 'table-wrap'
              : 'table-wrap hide'}
            id='stats-match-records'
          >
            <table className='standings-table'>
              <thead>
                <tr>
                  <th>Record</th>
                  <th className='num'>Value</th>
                  <th>Match / Pair</th>
                  <th className='num records-hide-sm' id='records-last-col'>Ladder</th>
                </tr>
              </thead>
              <tbody id='stats-records-body'>
                {statsUi.renderMatchRecordsRowsNode({
                  highlights: clientPayload.highlightsByScope.all ?? [],
                  showLadder: true,
                })}
              </tbody>
            </table>
          </div>
          <div className='table-wrap' id='stats-agents-records'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th className='sortable' data-rec-sort='name'>Agent</th>
                  <th className='records-hide-sm' id='rec-ladder-th'>Ladder</th>
                  <th
                    className='num sortable'
                    data-rec-sort='peakElo'
                    title='Peak non-provisional MAP Elo'
                  >
                    Peak Elo
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='bestRank'
                    title='Best official non-provisional rank'
                  >
                    Best #
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='top1MaxSeconds'
                    title='Longest continuous time held at #1'
                  >
                    #1 Reign
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='maxUnbeatenStreak'
                    title='Longest consecutive unbeaten streak (W or T)'
                  >
                    Unbeaten
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='maxWinlessStreak'
                    title='Longest consecutive winless streak (L or T)'
                  >
                    Winless
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='maxWinStreak'
                    title='Longest consecutive outright win streak'
                  >
                    Win
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='maxLossStreak'
                    title='Longest consecutive outright loss streak'
                  >
                    Loss
                  </th>
                  <th className='num sortable records-hide-sm' data-rec-sort='matches'>
                    Matches
                  </th>
                </tr>
              </thead>
              <tbody id='stats-agent-records-body'>
                {statsUi.renderAgentRecordRowsNode({
                  rows: clientPayload.recordsByScope.all ?? [],
                  sortKey: 'peakElo',
                  sortDir: -1,
                  showLadder: true,
                  includeMatches: true,
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <div id='stats-tooltip' className='stats-tooltip hide' />
      <script id='arena-stats-data' type='application/json'>{util.raw(safeJson)}</script>
      {renderClientScript('client-stats')}
    </>
  );

  const header = build.injectLiveBanner(
    build.header(<a href='/arena/' className='subtle'>Stats</a>),
    liveTournament,
    restarting
  );
  return renderer.render({
    id: 'stats',
    title: 'Arena Stats | pkmn.ai',
    description:
      'Arena statistics, rating distributions, matchmaking balance, records, and telemetry ' +
      'across competitive Pokémon AI ladders.',
    header,
    path: '/arena/stats/',
    style,
    content,
  });
}
