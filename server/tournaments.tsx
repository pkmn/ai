import * as fs from 'fs';
import * as path from 'path';

import * as site from 'site';

import type * as db from '../db';
import {Renderer, header, injectLiveBanner} from '../static/build';
import * as fmt from '../static/ui/format';
import * as tourUi from '../static/ui/tournaments';
import * as util from '../static/util';

import * as arena from './arena';
import {renderClientScript} from './bundle';
import {humanizePackedTeam} from './teams';
import {
  SuperfinalSide,
  SuperfinalSummary,
  TournamentSpeciesUsage,
  UpcomingTournamentMatch,
  buildBergerPairs,
  computeRoundRobinQualification,
  computeSuperfinalSummary,
  computeTournamentUsageStats,
  computeUpcomingTournamentMatches,
  formatEtaCompact,
  parsePackedTeamSets,
} from './tournaments/compute';
import * as render from './ui';

export type LiveBroadcast = arena.LiveBroadcast;

const TOURNAMENTS_STYLE = fs.readFileSync(util.root('static', 'style', 'tournaments.css'), 'utf8');

export const speciesToMinispriteSlug = util.speciesToMinispriteSlug;
export const parsePackedTeamSpecies = tourUi.parsePackedTeamSpecies;
export type PackedTeamSet = tourUi.PackedTeamSet;
export type RoundRobinQualification = tourUi.RoundRobinQualification;
export {
  buildBergerPairs,
  computeRoundRobinQualification,
  computeSuperfinalSummary,
  computeTournamentUsageStats,
  computeUpcomingTournamentMatches,
  formatEtaCompact,
  parsePackedTeamSets,
};
export type {
  SuperfinalSide,
  SuperfinalSummary,
  TournamentSpeciesUsage,
  UpcomingTournamentMatch,
};

function renderClockSide(
  slot: 'p1' | 'p2',
  clock: arena.BroadcastClock & {team?: string},
  timer: arena.TimerSettings,
  committed = false,
  format?: string
): util.Html {
  return tourUi.renderClockSide({
    slot,
    clock,
    startingBankSeconds: timer.startingSeconds,
    maxTurnSeconds: timer.maxPerTurnSeconds,
    committed,
    humanize: raw => humanizePackedTeam(raw, format),
  });
}

function extractLiveTables(
  tournamentId: string,
  broadcast?: arena.LiveBroadcast
): arena.BroadcastTable[] {
  if (broadcast?.tournamentId !== tournamentId) return [];
  const norm = arena.normalizeLiveBroadcast(broadcast);
  return norm.tables.filter(tb => !tb.idle && tb.live !== false && Boolean(tb.p1 && tb.p2));
}

function renderBroadcastSectionHtml(
  tournament: db.TournamentRow,
  broadcast?: arena.LiveBroadcast
): {
  node: util.Html;
  isActive: boolean;
  normalized?: arena.LiveBroadcast;
  selectedTable?: number;
  viewerInit?: {
    lines: string[];
    p1Lines?: string[];
    p2Lines?: string[];
    p1Pokemon?: unknown[];
    p2Pokemon?: unknown[];
    live: boolean;
    side: 'p1';
  };
} {
  const isActive = broadcast?.tournamentId === tournament.id;
  const norm = isActive && broadcast ? arena.normalizeLiveBroadcast(broadcast) : undefined;
  const selected = norm?.tables.find(tb => !tb.idle && tb.p1 && tb.p2) ??
    norm?.tables.find(tb => tb.p1 && tb.p2) ??
    norm?.tables[0];

  const p1Clock = selected?.p1 ?? norm?.p1;
  const p2Clock = selected?.p2 ?? norm?.p2;
  const hasActiveBroadcast = Boolean(norm && p1Clock && p2Clock);
  const broadcastAiHtml = norm && p1Clock && p2Clock
    ? render.renderAiPanelHtml(
      p1Clock.name,
      p2Clock.name,
      selected?.p1?.info,
      selected?.p2?.info,
      selected?.winHistory
    )
    : '';
  const timer = arena.timerSettingsForFormat(tournament.format, tournament.rules);
  const isLive = selected
    ? (!selected.idle && selected.live !== false)
    : Boolean(norm && norm.live !== false);
  const seriesLeft = selected?.seriesLeftHtml ?? norm?.seriesLeftHtml ?? '<strong>Replay</strong>';
  const seriesRight = selected?.seriesRightHtml ??
    norm?.seriesRightHtml ??
    '<span class="muted">—</span>';

  // Sandboxed Showdown replay iframe (`sandbox="allow-scripts"` without `allow-same-origin`)
  // isolates third-party battle client DOM/scripts from `pkmn.ai` session cookies.
  const node = (
    <>
      <div id='table-nav-wrap'>
        {norm && norm.tables.length > 0 && tourUi.renderTableNavNode(
          tournament.id,
          norm.tables,
          selected?.table ?? 1
        )}
      </div>
      <div className='broadcast'>
        <div className='series-bar'>
          <span id='series-left'>{util.raw(seriesLeft)}</span>
          <span id='series-right'>{util.raw(seriesRight)}</span>
        </div>
        {norm && p1Clock && p2Clock ? (
          <div className='clock-bar' id='clock-bar'>
            {renderClockSide(
              'p1', p1Clock, timer, isLive && !p1Clock.thinking && p2Clock.thinking,
              tournament.format
            )}
            {renderClockSide(
              'p2', p2Clock, timer, isLive && !p2Clock.thinking && p1Clock.thinking,
              tournament.format
            )}
          </div>
        ) : (
          <div className='clock-bar hide' id='clock-bar' />
        )}
        <div className='team-sheet-drawer hide' id='live-team-sheet' />
        {broadcastAiHtml ? (
          <div className='ai-panel' id='broadcast-ai'>{util.raw(broadcastAiHtml)}</div>
        ) : (
          <div className='ai-panel hide' id='broadcast-ai' />
        )}
        <div className='viewer-wrap'>
          <iframe
            id='ps-viewer-frame'
            className='viewer-frame'
            src={hasActiveBroadcast ? '/arena/viewer/' : undefined}
            title='Pokémon Showdown battle viewer'
            sandbox='allow-scripts'
          />
        </div>
      </div>
    </>
  );

  if (!norm || !p1Clock || !p2Clock) {
    return {node, isActive: false};
  }

  const lines = selected?.lines ?? norm.lines;
  const p1Lines = selected?.p1Lines ?? norm.p1Lines;
  const p2Lines = selected?.p2Lines ?? norm.p2Lines;
  const p1Pokemon = selected?.p1?.pokemon;
  const p2Pokemon = selected?.p2?.pokemon;

  return {
    node,
    isActive: true,
    normalized: norm,
    selectedTable: selected?.table ?? 1,
    viewerInit: {
      lines,
      p1Lines,
      p2Lines,
      p1Pokemon,
      p2Pokemon,
      live: isLive,
      side: 'p1',
    },
  };
}

function renderSuperfinalBannerNode(
  sf: SuperfinalSummary | undefined,
  bestOf: number,
  links: render.AgentLinkContext
): util.Child {
  if (!sf) return undefined;
  const p1Href = render.resolveAgentHref(
    links,
    sf.p1.entrant.agentSlug,
    sf.p1.entrant.agentName,
    undefined,
    sf.p1.entrant.version
  );
  const p2Href = render.resolveAgentHref(
    links,
    sf.p2.entrant.agentSlug,
    sf.p2.entrant.agentName,
    undefined,
    sf.p2.entrant.version
  );
  const unit = bestOf > 1 ? 'Match' : 'Game';
  const p1Pct = sf.total > 0 ? Math.min(100, (sf.p1.points / sf.total) * 100) : 0;
  const p2Pct = sf.total > 0 ? Math.min(100 - p1Pct, (sf.p2.points / sf.total) * 100) : 0;
  const clinchLeft = sf.total > 0 ? Math.min(99, (sf.clinchTarget / sf.total) * 100) : 50.5;
  const targetLabel = Number.isInteger(sf.clinchTarget)
    ? String(sf.clinchTarget)
    : sf.clinchTarget.toFixed(1);
  let clinchText: string;
  if (sf.clinchedBy === 'p1') {
    clinchText = `${sf.p1.entrant.agentName} clinched`;
  } else if (sf.clinchedBy === 'p2') {
    clinchText = `${sf.p2.entrant.agentName} clinched`;
  } else if (sf.completed) {
    clinchText = 'Series tied';
  } else if (sf.p1.points === sf.p2.points) {
    clinchText = sf.p1.points >= sf.clinchTarget
      ? `First to ${targetLabel} · Sudden death, next win clinches`
      : `First to ${targetLabel} · Tied, ${sf.p1.needed.toFixed(1)} needed`;
  } else {
    const leader = sf.p1.points > sf.p2.points ? sf.p1 : sf.p2;
    clinchText =
      `First to ${targetLabel} · ` +
      `${leader.entrant.agentName} needs ${leader.needed.toFixed(1)}`;
  }

  return (
    <div className='sf-banner' id='superfinal-banner'>
      <div className='sf-banner-head'>
        <strong>Superfinal · {unit} {sf.played} / {sf.total}</strong>
        <span className='muted'>{clinchText}</span>
      </div>
      <div className='sf-banner-score'>
        <div>
          {fmt.renderAgentLink(sf.p1.entrant.agentName, p1Href, true)}{' '}
          <code className='muted'>{sf.p1.entrant.version}</code>
          <div className='sf-side-sub muted'>
            {sf.p1.wins}–{sf.ties}–{sf.p2.wins}
          </div>
        </div>
        <div className='sf-score-mid'>
          <span className={sf.p1.points > sf.p2.points ? 'yes' : undefined}>
            {sf.p1.points.toFixed(1)}
          </span>
          <span className='muted'> – </span>
          <span className={sf.p2.points > sf.p1.points ? 'yes' : undefined}>
            {sf.p2.points.toFixed(1)}
          </span>
        </div>
        <div className='sf-side-right'>
          {fmt.renderAgentLink(sf.p2.entrant.agentName, p2Href, true)}{' '}
          <code className='muted'>{sf.p2.entrant.version}</code>
          <div className='sf-side-sub muted'>
            {sf.p2.wins}–{sf.ties}–{sf.p1.wins}
          </div>
        </div>
      </div>
      <div className='sf-bar-track'>
        <div className='sf-bar-p1' style={`width:${p1Pct.toFixed(1)}%`} />
        <div className='sf-bar-gap' />
        <div className='sf-bar-p2' style={`width:${p2Pct.toFixed(1)}%`} />
        <div
          className='sf-bar-clinch'
          style={`left:${clinchLeft.toFixed(1)}%`}
          title={`Clinch threshold: ${targetLabel} pts`}
        />
      </div>
    </div>
  );
}

function renderTournamentStandingsNode(opts: {
  tournament: db.TournamentRow;
  entrants: db.TournamentEntrantView[];
  hasSuperfinal: boolean;
  qualification: ReadonlyMap<number, RoundRobinQualification>;
  sfSummary?: SuperfinalSummary;
  liveTables: arena.BroadcastTable[];
  links: render.AgentLinkContext;
}): util.Html {
  const {
    tournament,
    entrants,
    hasSuperfinal,
    qualification,
    sfSummary,
    liveTables,
    links,
  } = opts;
  if (entrants.length === 0) {
    return (
      <div id='standings-body'>
        <p className='empty-state muted'>No entrants registered yet.</p>
      </div>
    );
  }

  if (tournament.status === 'scheduled') {
    const ordered = [...entrants].sort(
      (a, b) => a.submittedAt - b.submittedAt || a.seed - b.seed
    );
    return (
      <div id='standings-body'>
        <util.PaginatedTable
          head={(
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th className='num'>Submitted</th>
            </tr>
          )}
          pager={{
            id: 'standings-pager',
            label: 'Entrants pagination',
            total: ordered.length,
            singular: 'entrant',
            plural: 'entrants',
            manual: true,
          }}
        >
          {ordered.map((e, idx) => {
            const href = render.resolveAgentHref(
              links,
              e.agentSlug,
              e.agentName,
              undefined,
              e.version
            );
            return (
              <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
                <td><strong>{idx + 1}</strong></td>
                <td>
                  {fmt.renderAgentLink(e.agentName, href, true)}{' '}
                  <code className='muted'>{e.version}</code>
                </td>
                <td className='num muted'>
                  <util.Time
                    epoch={e.submittedAt}
                    format='date'
                    title={[{prefix: 'Submitted ', epoch: e.submittedAt}]}
                  />
                </td>
              </tr>
            );
          })}
        </util.PaginatedTable>
      </div>
    );
  }

  const isMultiGame = tournament.bestOf > 1;
  const wtlTitle = isMultiGame
    ? `Best-of-${tournament.bestOf} match Wins – Ties – Losses`
    : 'Standalone individual game Wins – Ties – Losses';

  const standingsDisplay: tourUi.TournamentStandingDisplay[] = entrants.map((e, idx) => ({
    rank: e.finalRank ?? idx + 1,
    versionId: e.versionId,
    slug: e.agentSlug,
    name: e.agentName,
    version: e.version,
    elo: Math.round(e.elo),
    ci95: Math.round(1.96 * e.se),
    points: e.points,
    sonnebornBerger: Math.round(e.sonnebornBerger),
    wins: e.gameWins,
    losses: e.gameLosses,
    ties: e.gameTies,
  }));
  const resolveHref: fmt.AgentHrefResolver = (slug, name, hash, version) =>
    render.resolveAgentHref(links, slug, name, hash, version);

  const rrTable = (
    <div id='standings-rr' className='tour-pane'>
      <div id='standings-body'>
        {tourUi.renderStandingsBodyInner({
          status: tournament.status,
          bestOf: tournament.bestOf,
          gamesPerMatchup: tournament.gamesPerMatchup,
          hasSuperfinal,
          standings: standingsDisplay,
          qualification,
          liveTables,
          resolveHref,
        })}
      </div>
    </div>
  );

  if (!hasSuperfinal || !sfSummary) {
    return rrTable;
  }

  const sfRows = [
    {
      rank: sfSummary.p1.points >= sfSummary.p2.points ? 1 : 2,
      ent: sfSummary.p1.entrant,
      wins: sfSummary.p1.wins,
      ties: sfSummary.ties,
      losses: sfSummary.p2.wins,
      pts: sfSummary.p1.points,
      needed: sfSummary.p1.needed,
      clinched: sfSummary.clinchedBy === 'p1',
    },
    {
      rank: sfSummary.p2.points > sfSummary.p1.points ? 1 : 2,
      ent: sfSummary.p2.entrant,
      wins: sfSummary.p2.wins,
      ties: sfSummary.ties,
      losses: sfSummary.p1.wins,
      pts: sfSummary.p2.points,
      needed: sfSummary.p2.needed,
      clinched: sfSummary.clinchedBy === 'p2',
    },
  ].sort((a, b) => b.pts - a.pts);

  return (
    <>
      <nav className='subnav tour-subnav' aria-label='Standings stage'>
        <ul>
          <li>
            <input
              type='radio'
              name='standings-stage'
              id='st-stage-rr'
              value='rr'
              data-standings-stage='rr'
              checked
            />
            <label htmlFor='st-stage-rr'>Round Robin</label>
          </li>
          {' — '}
          <li>
            <input
              type='radio'
              name='standings-stage'
              id='st-stage-sf'
              value='sf'
              data-standings-stage='sf'
            />
            <label htmlFor='st-stage-sf'>Superfinal</label>
          </li>
        </ul>
      </nav>
      {rrTable}
      <div id='standings-sf' className='tour-pane hide'>
        <div className='table-wrap'>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Finalist</th>
                <th className='num' title={wtlTitle}>W–T–L</th>
                <th className='num'>Points</th>
                <th className='num'>Clinch</th>
              </tr>
            </thead>
            <tbody>
              {sfRows.map(r => {
                const href = render.resolveAgentHref(
                  links,
                  r.ent.agentSlug,
                  r.ent.agentName,
                  undefined,
                  r.ent.version
                );
                const clinchCell: util.Child = r.clinched
                  ? <span className='yes'>Clinched</span>
                  : sfSummary.clinchedBy
                    ? <span className='muted'>—</span>
                    : <span className='muted'>+{r.needed.toFixed(1)}</span>;
                return (
                  <tr>
                    <td><strong>{r.rank}</strong></td>
                    <td>
                      {fmt.renderAgentLink(r.ent.agentName, href, true)}{' '}
                      <code className='muted'>{r.ent.version}</code>
                    </td>
                    <td className='num'>{r.wins}–{r.ties}–{r.losses}</td>
                    <td className='num'>
                      <strong>{r.pts.toFixed(1)}</strong>{' '}
                      <span className='muted'>/ {sfSummary.total}</span>
                    </td>
                    <td className='num'>{clinchCell}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function renderTournamentCrosstableNode(opts: {
  bestOf?: number;
  entrants: db.TournamentEntrantView[];
  pairs: db.TournamentPairRecord[];
  liveTables: arena.BroadcastTable[];
  links: render.AgentLinkContext;
}): {node: util.Html; isEmpty: boolean} {
  const {bestOf, entrants, pairs, liveTables, links} = opts;
  const res = tourUi.renderCrosstableBodyInner({
    bestOf: bestOf ?? 1,
    entrants: entrants.map(e => ({
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
    })),
    pairs: pairs.map(p => ({
      stage: 'Round Robin',
      lowVersionId: p.lowVersionId,
      highVersionId: p.highVersionId,
      lowWins: p.lowWins,
      highWins: p.highWins,
      ties: p.ties,
    })),
    liveTables,
    resolveHref: (slug, name, hash, version) =>
      render.resolveAgentHref(links, slug, name, hash, version),
  });
  return {
    isEmpty: res.isEmpty,
    node: <div id='crosstable-body'>{res.node}</div>,
  };
}

function renderTournamentScheduleNode(
  upcoming: readonly UpcomingTournamentMatch[],
  liveTables: readonly arena.BroadcastTable[],
  links: render.AgentLinkContext
): util.Html {
  return (
    <div id='games-tab-upcoming' className='tour-pane hide'>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Slot</th>
              <th>Player 1</th>
              <th>Player 2</th>
              <th>Status</th>
              <th className='num'>Estimated Start</th>
            </tr>
          </thead>
          <tbody>
            {liveTables.map(tb => {
              const p1 = tb.p1!;
              const p2 = tb.p2!;
              const codePrefix = tb.stage === 'Superfinal' ? 'SF' : 'RR';
              const codeNum = tb.stage === 'Superfinal'
                ? (tb.matchupGame ?? 1)
                : (tb.cycle ?? 1);
              const p1Href = p1.slug
                ? render.resolveAgentHref(links, p1.slug, p1.name, undefined, p1.version)
                : undefined;
              const p2Href = p2.slug
                ? render.resolveAgentHref(links, p2.slug, p2.name, undefined, p2.version)
                : undefined;
              return (
                <tr className='live-game-row'>
                  <td><code>{`${codePrefix}${codeNum}`}</code></td>
                  <td>{fmt.renderAgentLink(p1.name, p1Href, false)}</td>
                  <td>{fmt.renderAgentLink(p2.name, p2Href, false)}</td>
                  <td>
                    <a href='#live' className='live-pill' data-live-table={tb.table}>
                      {'\u25cf'} T{tb.table}
                    </a>
                  </td>
                  <td className='num muted'>—</td>
                </tr>
              );
            })}
            {upcoming.map((u, idx) => {
              const p1Href = render.resolveAgentHref(
                links,
                u.p1.agentSlug,
                u.p1.agentName,
                undefined,
                u.p1.version
              );
              const p2Href = render.resolveAgentHref(
                links,
                u.p2.agentSlug,
                u.p2.agentName,
                undefined,
                u.p2.version
              );
              return (
                <tr>
                  <td><code>{u.code}</code></td>
                  <td>
                    {fmt.renderAgentLink(u.p1.agentName, p1Href, false)}{' '}
                    <code className='muted'>{u.p1.version}</code>
                  </td>
                  <td>
                    {fmt.renderAgentLink(u.p2.agentName, p2Href, false)}{' '}
                    <code className='muted'>{u.p2.version}</code>
                  </td>
                  <td className='muted'>{idx === 0 ? 'Up next' : 'Queued'}</td>
                  <td className='num muted'>
                    {u.etaSeconds !== undefined ? formatEtaCompact(u.etaSeconds) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function renderTournamentUsageNode(usage: readonly TournamentSpeciesUsage[]): util.Html {
  const hasItem = usage.some(u => Boolean(u.topItem));
  const hasAbility = usage.some(u => Boolean(u.topAbility));
  const hasTera = usage.some(u => Boolean(u.topTera));
  const hasMoves = usage.some(u => u.topMoves.length > 0);
  return (
    <div id='games-tab-usage' className='tour-pane hide'>
      <div className='table-wrap'>
        <table className='usage-table'>
          <thead>
            <tr>
              <th className='sortable' data-ucol='0' data-utype='str'>Species</th>
              <th className='num sortable' data-ucol='1' data-utype='num'>Usage</th>
              {hasItem && <th>Common Item</th>}
              {hasAbility && <th>Common Ability</th>}
              {hasTera && <th>Common Tera</th>}
              {hasMoves && <th>Common Moves</th>}
            </tr>
          </thead>
          <tbody>
            {usage.map(u => (
              <tr>
                <td data-val={u.species}>
                  {util.renderSpeciesMinisprites([u.species])}{' '}
                  <strong>{u.species}</strong>
                </td>
                <td className='num' data-val={u.usagePct.toFixed(2)}>
                  {u.usagePct.toFixed(1)}%{' '}
                  <span className='muted'>({u.appearances})</span>
                </td>
                {hasItem && <td className='muted'>{u.topItem ?? '—'}</td>}
                {hasAbility && <td className='muted'>{u.topAbility ?? '—'}</td>}
                {hasTera && <td className='muted'>{u.topTera ?? '—'}</td>}
                {hasMoves && (
                  <td className='muted'>
                    {u.topMoves.length > 0 ? u.topMoves.join(', ') : '—'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function renderTournamentGamesNode(opts: {
  tournament: db.TournamentRow;
  games: db.TournamentGameView[];
  liveTables: arena.BroadcastTable[];
  upcoming: readonly UpcomingTournamentMatch[];
  usage: readonly TournamentSpeciesUsage[];
  totalCompletedCount: number;
  links: render.AgentLinkContext;
  logFiles?: ReadonlySet<string>;
  nowSec: number;
}): util.Html {
  const {
    tournament,
    games,
    liveTables,
    upcoming,
    usage,
    totalCompletedCount,
    links,
    logFiles,
    nowSec,
  } = opts;
  const {publicDir} = links;
  const isMultiGame = tournament.bestOf > 1;
  const unitSingular = isMultiGame ? 'match' : 'game';
  const unitPlural = isMultiGame ? 'matches' : 'games';
  const resolvedLogs = logFiles ?? arena.listTournamentLogFiles(publicDir, tournament.id);
  const tourPrefix = `/arena/tournaments/${encodeURIComponent(tournament.id)}/`;

  const resolveHref: fmt.AgentHrefResolver = (slug, name, hash, version) =>
    render.resolveAgentHref(links, slug, name, hash, version);
  const humanize = (packed: string) => humanizePackedTeam(packed, tournament.format);

  const liveRows = liveTables.map((tb, idx) => tourUi.renderTournamentLiveGameRow({
    tb,
    resolveHref,
    hidden: idx >= util.TABLE_PAGE_SIZE,
    humanize,
  }));

  const completedRows = games.map((g, idx) => {
    const singleLogRel = `${g.id}.log.json`;
    const singleLogUrl = resolvedLogs.has(singleLogRel)
      ? `${tourPrefix}${encodeURIComponent(singleLogRel)}`
      : undefined;
    const gameLogUrls = g.games.map(gm => {
      const gRel = `${g.id}-g${gm.gameNumber}.log.json`;
      if (resolvedLogs.has(gRel)) return `${tourPrefix}${encodeURIComponent(gRel)}`;
      return gm.gameNumber === 1 && g.games.length === 1 ? singleLogUrl : undefined;
    });
    return tourUi.renderTournamentCompletedGameRowPair({
      game: g,
      bestOf: tournament.bestOf,
      nowSeconds: nowSec,
      resolveHref,
      gameLogUrls,
      hidden: liveTables.length + idx >= util.TABLE_PAGE_SIZE,
      humanize,
    });
  });

  const archive = arena.resolveTournamentArchive(publicDir, tournament.id);
  const countStr = totalCompletedCount.toLocaleString('en-US');
  const totalGameRows = liveTables.length + Math.max(totalCompletedCount, games.length);
  const hasUpcoming = upcoming.length > 0;
  const hasUsage = usage.length > 0;
  const showGamesTabs = hasUpcoming || hasUsage;

  return (
    <>
      {showGamesTabs && (
        <nav className='subnav tour-subnav' aria-label='Games view'>
          <ul>
            <li>
              <input
                type='radio'
                name='games-tab'
                id='gtab-completed'
                value='completed'
                data-games-tab='completed'
                checked
              />
              <label htmlFor='gtab-completed'>Completed ({countStr})</label>
            </li>
            {hasUpcoming && (
              <>
                {' — '}
                <li>
                  <input
                    type='radio'
                    name='games-tab'
                    id='gtab-upcoming'
                    value='upcoming'
                    data-games-tab='upcoming'
                  />
                  <label htmlFor='gtab-upcoming'>Upcoming ({upcoming.length})</label>
                </li>
              </>
            )}
            {hasUsage && (
              <>
                {' — '}
                <li>
                  <input
                    type='radio'
                    name='games-tab'
                    id='gtab-usage'
                    value='usage'
                    data-games-tab='usage'
                  />
                  <label htmlFor='gtab-usage'>Usage ({usage.length})</label>
                </li>
              </>
            )}
          </ul>
        </nav>
      )}
      <div id='games-tab-completed' className='tour-pane'>
        <util.PaginatedTable
          tbodyId='games-tbody'
          head={(
            <tr>
              <th>{isMultiGame ? 'Match' : 'Game'}</th>
              <th>Player 1</th>
              <th>{'\u00a0'}</th>
              <th>Player 2</th>
              <th>{'\u00a0'}</th>
              <th className='center'>Result</th>
              <th className='num'>Completed</th>
            </tr>
          )}
          pager={{
            id: 'games-pager',
            label: isMultiGame ? 'Matches pagination' : 'Games pagination',
            total: totalGameRows,
            singular: unitSingular,
            plural: unitPlural,
            prevLabel: '\u2190 Newer',
            nextLabel: 'Older \u2192',
            server: true,
          }}
        >
          {liveRows.length === 0 && completedRows.length === 0 ? (
            <tr className='empty-row'>
              <td colSpan={7} className='center muted'>
                No completed {unitPlural} yet.
              </td>
            </tr>
          ) : (
            [...liveRows, ...completedRows]
          )}
        </util.PaginatedTable>
        <p className='meta meta-archive' id='games-archive-meta'>
          {tourUi.renderTournamentArchiveMetaInner({
            tournamentId: tournament.id,
            status: tournament.status,
            completedGames: totalCompletedCount,
            unitPlural,
            archive,
          })}
        </p>
      </div>
      {hasUpcoming && renderTournamentScheduleNode(upcoming, liveTables, links)}
      {hasUsage && renderTournamentUsageNode(usage)}
    </>
  );
}

export function formatTournamentName(name: string): string {
  return name
    .replace(/^Tournament #\d+:\s*/i, '')
    .replace(/\(?\bBO(\d+)\b\)?/gi, '(Bo$1)');
}

export function renderArenaTournamentsSummaryHtml(opts: {
  db: db.Database;
  links: render.AgentLinkContext;
  tournaments?: db.TournamentRow[];
  entrantsByTournament?: ReadonlyMap<string, db.TournamentEntrantView[]>;
}): string {
  const {db, links, entrantsByTournament} = opts;
  const tournaments = opts.tournaments ?? db.getTournaments();
  if (tournaments.length === 0) {
    return String(<p className='empty-state muted'>No tournaments scheduled yet.</p>);
  }

  const sorted = [...tournaments].sort(
    (a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id)
  );

  return String(
    <util.PaginatedTable
      head={(
        <tr>
          <th>Date</th>
          <th>Name</th>
          <th>Winner</th>
          <th className='num'>Entrants</th>
        </tr>
      )}
      pager={{
        id: 'tournaments-pager',
        label: 'Tournaments pagination',
        total: sorted.length,
        singular: 'tournament',
        plural: 'tournaments',
      }}
    >
      {sorted.map((t, idx) => {
        const tourHref = `/arena/tournaments/${encodeURIComponent(t.id)}/`;
        const entrants =
          entrantsByTournament?.get(t.id) ?? db.getTournamentEntrants(t.id);
        const hideCls = idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined;
        const dateCell = t.status === 'running' ? (
          <td data-tour-date='' data-starts-at={t.startsAt}>
            <a href={tourHref} className='live-pill'>{'\u25cf'} LIVE</a>
          </td>
        ) : (
          <td data-tour-date='' data-starts-at={t.startsAt}>
            <util.Time
              epoch={t.startsAt}
              format='date'
              title={[{prefix: 'Starts ', epoch: t.startsAt}]}
            />
          </td>
        );
        const displayName = formatTournamentName(t.name);

        let winnerCell: util.Child = <td className='muted'>-</td>;
        if (t.status === 'completed') {
          const winner = entrants.find(e => e.finalRank === 1) ?? entrants[0];
          if (winner) {
            const wHref = render.resolveAgentHref(
              links,
              winner.agentSlug,
              winner.agentName,
              arena.formatToLadderSlot(t.format),
              winner.version
            );
            winnerCell = (
              <td>
                {fmt.renderAgentLink(winner.agentName, wHref, true)}{' '}
                <code className='muted'>{winner.version}</code>
              </td>
            );
          }
        }

        return (
          <tr className={hideCls} data-tournament-id={t.id}>
            {dateCell}
            <td>
              <a href={tourHref} className='subtle'><strong>{displayName}</strong></a>
            </td>
            {winnerCell}
            <td className='num'>{entrants.length}</td>
          </tr>
        );
      })}
    </util.PaginatedTable>
  );
}

function renderTournamentRulesNode(staticDir: string, tournamentId: string): util.Child {
  if (!/^[A-Za-z0-9_-]+$/.test(tournamentId)) return undefined;
  const rulesPath = path.join(staticDir, 'tours', `${tournamentId}.dj`);
  if (!fs.existsSync(rulesPath)) return undefined;
  const body = site.html
    .render(fs.readFileSync(rulesPath, 'utf8'))
    .replace(/href="([^"]+\.txt)\/"/g, 'href="$1"')
    .replace(/<table\b/g, '<div class="table-wrap"><table')
    .replace(/<\/table>/g, '</table></div>')
    .trim();
  if (!body) return undefined;
  return <section className='tour-rules'>{util.raw(body)}</section>;
}

function describeTournament(
  t: Pick<db.TournamentRow, 'name' | 'status'>,
  fmtTitle: string,
  entrants: readonly db.TournamentEntrantView[],
  sfSummary?: SuperfinalSummary
): string {
  const n = entrants.length;
  if (t.status === 'scheduled') {
    if (n > 0) {
      const noun = n === 1 ? 'entrant' : 'entrants';
      return (
        `${t.name} (${fmtTitle}) — upcoming competitive Pokémon AI tournament for Pokémon ` +
        `Showdown bots on pkmn.ai with ${n} ${noun}, schedule, and rules.`
      );
    }
    return (
      `${t.name} (${fmtTitle}) — upcoming competitive Pokémon AI tournament for Pokémon ` +
      'Showdown bots on pkmn.ai: schedule, rules, and entrants.'
    );
  }
  if (t.status === 'completed') {
    const winner = sfSummary?.clinchedBy
      ? sfSummary[sfSummary.clinchedBy].entrant
      : sfSummary && sfSummary.p1.points !== sfSummary.p2.points
        ? (sfSummary.p1.points > sfSummary.p2.points ? sfSummary.p1 : sfSummary.p2).entrant
        : (entrants.find(e => e.finalRank === 1) ?? entrants[0]);
    if (winner) {
      const noun = n === 1 ? 'agent' : 'agents';
      return (
        `${t.name} (${fmtTitle}) — completed competitive Pokémon AI tournament for Pokémon ` +
        `Showdown bots on pkmn.ai (${n} ${noun}, won by ${winner.agentName}), with final ` +
        'standings and battle replays.'
      );
    }
    return (
      `${t.name} (${fmtTitle}) — completed competitive Pokémon AI tournament for Pokémon ` +
      'Showdown bots on pkmn.ai, with final standings, crosstable, and battle replays.'
    );
  }
  if (n > 0) {
    const noun = n === 1 ? 'agent' : 'agents';
    return (
      `${t.name} (${fmtTitle}) — live competitive Pokémon AI tournament for Pokémon Showdown ` +
      `bots on pkmn.ai featuring ${n} ${noun}, standings, and battle replays.`
    );
  }
  return (
    `${t.name} (${fmtTitle}) — live competitive Pokémon AI tournament for Pokémon Showdown ` +
    'bots on pkmn.ai: standings, crosstable, and battle replays.'
  );
}

export function renderTournamentPage(opts: {
  db: db.Database;
  renderer: Renderer;
  tournament: db.TournamentRow;
  links: render.AgentLinkContext;
  staticDir?: string;
  tournamentBroadcast?: arena.LiveBroadcast;
  liveTournament?: {id: string; name: string};
  arenaRestarting?: boolean;
  nowSec?: number;
}): {html: string; json: arena.TournamentDocument} {
  const {
    db,
    renderer,
    tournament: t,
    links: baseLinks,
    staticDir = util.root('static'),
    tournamentBroadcast,
    liveTournament,
    arenaRestarting,
    nowSec = Math.floor(Date.now() / 1000),
  } = opts;
  const ladderHash = arena.formatToLadderSlot(t.format);
  const links: render.AgentLinkContext = ladderHash ? {...baseLinks, ladderHash} : baseLinks;
  const {publicDir} = links;

  const allTournaments = db.getTournaments();
  const entrants = db.getTournamentEntrants(t.id);
  const games = db.getTournamentGames(t.id, util.TABLE_PAGE_SIZE);
  const rrPairs = db.getTournamentCrosstable(t.id, 'Round Robin');
  const sfPairs = db.getTournamentCrosstable(t.id, 'Superfinal');
  const broadcastRes = renderBroadcastSectionHtml(t, tournamentBroadcast);
  const liveTables = extractLiveTables(t.id, tournamentBroadcast);
  const hasSf = sfPairs.length > 0 ||
    games.some(g => g.stage === 'Superfinal') ||
    liveTables.some(tb => tb.stage === 'Superfinal') ||
    Boolean(broadcastRes.normalized?.seriesLeftHtml.includes('Superfinal'));

  const isMultiGame = t.bestOf > 1;
  const n = entrants.length;
  const rrTotal = n >= 2 ? ((n * (n - 1)) / 2) * t.gamesPerMatchup : 0;
  const fmtTitle = render.FORMAT_TITLES[t.format] ?? t.format;
  const fmtShort = fmtTitle.replace(/^\[Gen \d+ Champions\]\s*/i, '');
  const fmtTooltip = `${fmtTitle} (${t.format}) · @pkmn/sim ${t.version}`;
  const timer = arena.timerSettingsForFormat(t.format, t.rules);
  const rrUnit = isMultiGame ? `Bo${t.bestOf} matches` : 'games';
  const sfUnit = isMultiGame ? 'match' : 'game';
  let sfPlayed = 0;
  for (const p of sfPairs) sfPlayed += p.lowWins + p.highWins + p.ties;
  const sfSuffix = t.superfinalPoints !== undefined
    ? (t.superfinalPoints > 0
      ? ` + First-to-${t.superfinalPoints} Superfinal`
      : hasSf
        ? ' + Superfinal'
        : '')
    : hasSf
      ? (sfPlayed > 0 && t.status === 'completed'
        ? ` + ${sfPlayed}-${sfUnit} Superfinal`
        : ' + Superfinal')
      : '';
  const structureLabel = `Round-Robin${sfSuffix}`;
  const structureTooltip = rrTotal > 0
    ? `G=${t.gamesPerMatchup} (${rrTotal.toLocaleString('en-US')} ${rrUnit})${sfSuffix}`
    : `G=${t.gamesPerMatchup}${sfSuffix}`;
  const teamTags: string[] = [];
  if (t.team === 'harvested') teamTags.push('Harvested Teams');
  else if (t.team === 'pools') teamTags.push('Shared Team Pool');
  else if (t.team === 'random') teamTags.push('Random Teams');
  else teamTags.push('Custom Teams');
  if (fmt.hasOpenTeamSheets(t.format, t.rules)) teamTags.push('Open Team Sheets');
  const teamSummary = teamTags.join(' · ');
  const shortHardware = fmt.formatShortHardware(t.hardware);

  const closesAt = db.getTournamentClosesAt(t.startsAt);

  let rrCompleted = 0;
  for (const p of rrPairs) rrCompleted += p.lowWins + p.highWins + p.ties;
  const completedCount = rrCompleted + sfPlayed;

  const sfSummary = hasSf
    ? computeSuperfinalSummary(entrants, sfPairs, t.status, t.superfinalPoints)
    : undefined;
  const sfParticipants = sfSummary
    ? new Set([sfSummary.p1.entrant.versionId, sfSummary.p2.entrant.versionId])
    : undefined;
  const qualification = computeRoundRobinQualification(
    entrants,
    rrPairs,
    t.gamesPerMatchup,
    sfParticipants
  );
  const teamOutcomes = t.status !== 'scheduled' ? db.getTournamentTeamOutcomes(t.id) : [];
  const usage = computeTournamentUsageStats(teamOutcomes, t.format);

  // Estimate rolling average match wall-clock duration from completed tournament timestamps.
  let avgMatchSeconds: number | undefined;
  if (t.status === 'running' && completedCount > 0) {
    const elapsed = Math.max(60, nowSec - t.startsAt);
    avgMatchSeconds = Math.max(15, (elapsed / completedCount) * Math.max(1, t.parallelTables));
  }
  const upcoming = computeUpcomingTournamentMatches({
    entrants,
    rrPairs,
    sfSummary,
    gamesPerMatchup: t.gamesPerMatchup,
    parallelTables: t.parallelTables,
    liveTables,
    status: t.status,
    avgMatchSeconds,
  });

  const progressSub: util.Child =
    t.status === 'running' && rrTotal > 0 ? (() => {
      const inSf = hasSf && sfSummary !== undefined;
      const done = inSf ? sfSummary.played : rrCompleted;
      const total = inSf ? sfSummary.total : rrTotal;
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      const rem = Math.max(0, total - done);
      const etaSeconds = rem > 0 && avgMatchSeconds !== undefined
        ? (rem * avgMatchSeconds) / Math.max(1, inSf ? 1 : t.parallelTables)
        : undefined;
      return (
        <>
          {inSf ? 'Superfinal' : 'Progress'}:{' '}
          <strong>{done.toLocaleString('en-US')} / {total.toLocaleString('en-US')}</strong>{' '}
          ({pct}%)
          {etaSeconds !== undefined && <> · {formatEtaCompact(etaSeconds)} left</>}
        </>
      );
    })() : undefined;

  const schedulePrimary: util.Child = t.status === 'scheduled' ? (
    <>Starts <util.Time epoch={t.startsAt} format='datetime' /></>
  ) : t.completedAt ? (
    <>
      Completed{' '}
      <util.Time
        epoch={t.completedAt}
        format='date'
        title={[{prefix: 'Completed ', epoch: t.completedAt}]}
      />
    </>
  ) : (
    <>Started <util.Time epoch={t.startsAt} format='datetime' /></>
  );
  const scheduleSub: util.Child = t.status === 'scheduled' ? (
    <>Entries close <util.Time epoch={closesAt} format='datetime' /></>
  ) : t.completedAt ? (
    <>
      Started{' '}
      <util.Time
        epoch={t.startsAt}
        format='date'
        title={[{prefix: 'Started ', epoch: t.startsAt}]}
      />
    </>
  ) : progressSub;

  const standingsNode = renderTournamentStandingsNode({
    tournament: t,
    entrants,
    hasSuperfinal: hasSf,
    qualification,
    sfSummary,
    liveTables,
    links,
  });
  const crossRes = renderTournamentCrosstableNode({
    bestOf: t.bestOf,
    entrants,
    pairs: rrPairs,
    liveTables,
    links,
  });

  const logFiles = arena.listTournamentLogFiles(publicDir, t.id);

  const gamesNode = renderTournamentGamesNode({
    tournament: t,
    games,
    liveTables,
    upcoming,
    usage,
    totalCompletedCount: completedCount,
    links,
    logFiles,
    nowSec,
  });

  const agentLinks: Record<string, string> = {};
  for (const e of entrants) {
    const href = render.resolveAgentHref(baseLinks, e.agentSlug, e.agentName);
    if (href) agentLinks[e.agentSlug] = href;
  }

  const json = arena.buildTournamentDocument(db, publicDir, t, 10_000, {
    entrants,
    games,
    rrPairs,
    sfPairs,
    logFiles,
    includeGames: false,
  });

  const packedTeams: Array<string | undefined> = [];
  for (const g of games) {
    packedTeams.push(g.p1.team, g.p2.team);
  }
  for (const tb of broadcastRes.normalized?.tables ?? []) {
    packedTeams.push(tb.p1?.team, tb.p2?.team);
  }
  const minisprites = util.collectTeamMinispriteCoords(packedTeams);

  const pageInit = {
    tournamentId: t.id,
    format: t.format,
    ladderHash,
    bestOf: t.bestOf,
    gamesPerMatchup: t.gamesPerMatchup,
    startingBankSeconds: timer.startingSeconds,
    maxTurnSeconds: timer.maxPerTurnSeconds,
    isVgcTimer: timer.timeoutAutoChoose,
    status: t.status,
    hasSuperfinal: hasSf,
    selectedTable: broadcastRes.selectedTable ?? 1,
    completedGames: json.completedGames,
    archiveHref: json.archiveHref,
    entrants: entrants.map(e => ({
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
      submittedAt: e.submittedAt,
    })),
    standings: json.standings,
    crosstable: json.crosstable,
    agentLinks,
    minisprites,
    broadcast: broadcastRes.normalized,
  };

  const content = (
    <>
      <div className='event-bar'>
        <select id='event-select' className='min-select' aria-label='Tournament event'>
          {allTournaments.map(other => {
            const href = `/arena/tournaments/${encodeURIComponent(other.id)}/`;
            return (
              <option value={href} selected={other.id === t.id}>
                {other.name}
              </option>
            );
          })}
        </select>
      </div>

      <div className='tour-meta'>
        <div className='tour-meta-grid'>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Format</div>
            <div className='tour-meta-val' title={fmtTooltip}>{fmtShort}</div>
            <div className='tour-meta-sub'>{teamSummary}</div>
          </div>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Entrants</div>
            <div className='tour-meta-val tour-meta-num'>
              {n}
              {t.status === 'scheduled' && t.maxEntrants !== undefined && (
                <span className='tour-meta-cap'> / {t.maxEntrants} cap</span>
              )}
            </div>
            <div className='tour-meta-sub' title={structureTooltip}>{structureLabel}</div>
          </div>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Schedule</div>
            <div className='tour-meta-val'>{schedulePrimary}</div>
            {scheduleSub && <div className='tour-meta-sub'>{scheduleSub}</div>}
          </div>
        </div>
        <div className='tour-meta-specs'>
          <span>
            <strong>Clock:</strong> {fmt.formatTimerLabel(timer)}
          </span>
          <span title={t.hardware}>
            <strong>Hardware:</strong> {shortHardware}
          </span>
        </div>
      </div>

      {renderTournamentRulesNode(staticDir, t.id)}

      {renderSuperfinalBannerNode(sfSummary, t.bestOf, links)}

      <section id='live' className={broadcastRes.isActive ? undefined : 'hide'}>
        {broadcastRes.node}
      </section>

      <section id='standings'>
        <h2>
          <a href='#standings' className='subtle'>
            {t.status === 'scheduled' ? 'Entrants' : 'Standings'}
          </a>
        </h2>
        {standingsNode}
      </section>

      <section id='crosstable' className={crossRes.isEmpty ? 'hide' : undefined}>
        <h2><a href='#crosstable' className='subtle'>Crosstable</a></h2>
        {crossRes.node}
      </section>

      <section id='games' className={t.status === 'scheduled' ? 'hide' : undefined}>
        <h2><a href='#games' className='subtle'>{isMultiGame ? 'Matches' : 'Games'}</a></h2>
        {gamesNode}
      </section>

      <script id='tournament-init' type='application/json'>
        {util.raw(util.safeJson({viewerInit: broadcastRes.viewerInit, pageInit}))}
      </script>
      {renderClientScript('client-tournament')}
    </>
  );

  const pageHeader = injectLiveBanner(
    header(<a href='/arena/' className='subtle'>Tournaments</a>),
    liveTournament ?? db.getRunningTournament(),
    arenaRestarting
  );
  const html = renderer.render({
    id: 'tournaments',
    title: `${t.name} | pkmn.ai`,
    description: describeTournament(t, fmtTitle, entrants, sfSummary),
    header: pageHeader,
    path: `/arena/tournaments/${t.id}/`,
    style: `${render.ARENA_STYLE}\n${TOURNAMENTS_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  });

  return {html, json};
}
