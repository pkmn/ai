import * as fs from 'fs';
import * as path from 'path';

import * as site from 'site';

import type * as db from '../../db';
import * as build from '../../static/build';
import * as fmt from '../../static/ui/format';
import * as util from '../../static/util';
import * as arena from '../arena';
import {renderClientScript} from '../bundle';
import type * as ratings from '../ratings';
import * as stats from '../stats';
import * as tournaments from '../tournaments';
import * as ui from '../ui';

import {
  ArchivedLadderSummary,
  ArenaTournamentSummary,
  StandingsDocument,
  StandingsLadder,
  buildStandingsLadder,
  isLadderLiveMatch,
} from './ladder';

const {ARENA_STYLE, FORMAT_TITLES} = ui;
type AgentLinkContext = ui.AgentLinkContext;
const {formatRelativeTime, renderAgentLink} = fmt;

const arenaBlurbCache = new Map<string, {mtimeMs: number; html: string}>();

function loadArenaBlurbHtml(staticDir: string): string {
  const file = path.join(staticDir, 'arena.dj');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return '';
  }
  const hit = arenaBlurbCache.get(file);
  if (hit?.mtimeMs === mtimeMs) return hit.html;
  const html = site.html.render(fs.readFileSync(file, 'utf8'));
  arenaBlurbCache.set(file, {mtimeMs, html});
  return html;
}

function getSortedPastLadders(allLadders: db.LadderRow[]): db.LadderRow[] {
  return allLadders
    .filter(l => l.status === 'settling' || l.status === 'archived')
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'settling' ? -1 : 1;
      return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
    });
}

export function buildStandingsDocument(opts: {
  db: db.Database;
  publicDir: string;
  nowSec: number;
}): StandingsDocument {
  const {db, publicDir, nowSec} = opts;
  const ladders = db.getCurrentLadders();
  const allLadders = db.getLadders();
  const pastLadders = getSortedPastLadders(allLadders);
  const hubSummaries = db.getLadderHubSummaries();
  const matchBoundsByLadder = db.getMatchBoundsByLadder();

  let latestDataAt: number | undefined;
  const bumpLatest = (ts?: number) => {
    if (ts !== undefined && (latestDataAt === undefined || ts > latestDataAt)) latestDataAt = ts;
  };
  for (const bounds of matchBoundsByLadder.values()) bumpLatest(bounds.lastAt);

  const jsonLadders: Record<string, StandingsLadder> = {};
  const preloaded = new Map<string, arena.PreloadedLadderData>();
  for (const l of ladders) {
    const entries = db.getLeaderboardEntries(l.id);
    const pairs = db.getPairAggregatesForLadder(l.id);
    preloaded.set(l.id, {entries, pairs});
    for (const e of entries) bumpLatest(e.submittedAt);
    jsonLadders[l.slot] = buildStandingsLadder(l, entries, pairs, l.slot, publicDir);
  }

  const settlingPastIds = pastLadders.filter(l => l.status === 'settling').map(l => l.id);
  const settlingEtas = settlingPastIds.length > 0
    ? arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set(settlingPastIds),
      nowSeconds: nowSec,
      preloaded,
    })
    : new Map<string, ratings.LadderSettlingEta>();

  const archivedLadderSummaries: ArchivedLadderSummary[] = pastLadders.map(l => {
    bumpLatest(l.archivedAt);
    const urlEnc = encodeURIComponent(l.id);
    const archive = arena.resolveLadderArchive(publicDir, l);
    const teamsHref = arena.isPoolsLadderPublic(l)
      ? `/arena/ladders/${urlEnc}/teams.json`
      : undefined;
    const settlingEta = l.status === 'settling' ? settlingEtas.get(l.id) : undefined;
    const settled = l.status === 'settling' &&
      (settlingEta ? settlingEta.provisionalCount === 0 : db.isLadderSettled(l));
    return {
      id: l.id,
      slot: l.slot,
      name: l.name,
      format: l.format,
      team: l.team,
      status: l.status as 'settling' | 'archived',
      ...(settled ? {settled: true} : {}),
      archivedAt: l.archivedAt,
      ...(settlingEta ? {settlingEta} : {}),
      href: `/arena/ladders/${urlEnc}/`,
      archiveHref: archive?.href,
      teamsHref,
      winner: hubSummaries.get(l.id)?.top1,
    };
  });

  const allTournaments = db.getTournaments();
  const tournamentSummaries: ArenaTournamentSummary[] = allTournaments.map(t => {
    bumpLatest(t.completedAt);
    const entrants = db.getTournamentEntrants(t.id);
    const top = entrants.find(e => e.finalRank === 1) ?? entrants[0];
    const archive = arena.resolveTournamentArchive(publicDir, t.id);
    return {
      id: t.id,
      name: t.name,
      format: t.format,
      status: t.status,
      startsAt: t.startsAt,
      closesAt: db.getTournamentClosesAt(t.startsAt),
      completedAt: t.completedAt,
      href: `/arena/tournaments/${encodeURIComponent(t.id)}/`,
      archiveHref: archive?.href,
      winner: top && t.status === 'completed'
        ? {
          slug: top.agentSlug,
          name: top.agentName,
          version: top.version,
          elo: Math.round(top.elo),
          ci95: Math.round(1.96 * top.se),
          points: top.points,
          wins: top.gameWins,
          losses: top.gameLosses,
          ties: top.gameTies,
        }
        : undefined,
    };
  });

  return {
    updatedAt: latestDataAt ?? nowSec,
    ladders: jsonLadders,
    archivedLadders: archivedLadderSummaries,
    tournaments: tournamentSummaries,
  };
}

function formatSeasonShortName(ladder: {slot: db.LadderSlot; name: string}): string {
  const clean = ladder.name.trim();
  if (!clean) return ladder.slot.toUpperCase();
  const paren = new RegExp(`^${ladder.slot}\\s*\\((.+)\\)$`, 'i').exec(clean);
  if (paren) return paren[1].trim();
  return clean;
}

export function renderArenaHubHtml(opts: {
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  staticDir: string;
  liveMatch?: arena.LiveMatch;
  restarting?: boolean;
  nowSec: number;
}): string {
  const {db, renderer, links, staticDir, liveMatch, restarting, nowSec} = opts;
  const ladders = db.getCurrentLadders();
  const allLadders = db.getLadders();
  const pastLadders = getSortedPastLadders(allLadders);
  const hubSummaries = db.getLadderHubSummaries();
  const matchBoundsByLadder = db.getMatchBoundsByLadder();
  const arenaStats = stats.computeHubVitals(db, nowSec);

  const pastBySlot = new Map<string, db.LadderRow[]>();
  for (const l of pastLadders) {
    const list = pastBySlot.get(l.slot) ?? [];
    list.push(l);
    pastBySlot.set(l.slot, list);
  }

  const ladderSummaryRows: util.Child[] = [];
  for (const l of ladders) {
    const summary = hubSummaries.get(l.id);
    const slotPast = pastBySlot.get(l.slot) ?? [];
    const hasPast = slotPast.length > 0;
    const fmtTitle = FORMAT_TITLES[l.format] ?? l.format;
    const ladderHref = `/arena/ladders/${encodeURIComponent(l.slot)}/`;
    const ladderCell = (
      <td>
        <a href={ladderHref} className='subtle' title={fmtTitle}>
          <strong><tt>{l.slot.toUpperCase()}</tt></strong>
        </a>
      </td>
    );

    let leaderCell: util.Child;
    if (summary?.top1 !== undefined) {
      const w = summary.top1;
      const wHash = encodeURIComponent(arena.ladderKey(l).toLowerCase());
      const wHref =
        `/projects/${encodeURIComponent(w.slug)}/?v=${encodeURIComponent(w.version)}#${wHash}`;
      leaderCell = (
        <td className='hub-leader'>
          {renderAgentLink(w.name, wHref, true)}{' '}
          <code className='muted'>{w.version}</code>
        </td>
      );
    } else {
      const stateLabel = l.status === 'upcoming'
        ? 'Upcoming'
        : summary?.hasActiveEntries
          ? 'Provisional'
          : 'No entries yet';
      leaderCell = <td className='hub-leader muted'>{stateLabel}</td>;
    }

    const isLive = isLadderLiveMatch(l, liveMatch);
    const slotPastLive = slotPast.some(past => isLadderLiveMatch(past, liveMatch));
    const lastTs = l.status !== 'upcoming' ? matchBoundsByLadder.get(l.id)?.lastAt : undefined;
    let lastCell: util.Child = <td className='num muted' data-hub-last=''>—</td>;
    if (isLive) {
      lastCell = (
        <td className='num' data-hub-last='' data-last-ts={lastTs}>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>
        </td>
      );
    } else if (lastTs !== undefined) {
      lastCell = (
        <td
          className='num muted'
          data-hub-last=''
          data-last-ts={lastTs}
          data-ts={lastTs}
          {...util.localizedTitle([{epoch: lastTs}])}
        >
          {formatRelativeTime(nowSec, lastTs)}
        </td>
      );
    }

    ladderSummaryRows.push(
      <tr
        className={hasPast ? (slotPastLive ? 'battle-row expanded' : 'battle-row') : undefined}
        data-ladder-id={l.id}
        data-ladder-status={l.status}
        data-slot={hasPast ? l.slot : undefined}
        data-auto-expanded={hasPast && slotPastLive ? '1' : undefined}
        tabIndex={hasPast ? 0 : undefined}
        aria-expanded={hasPast ? (slotPastLive ? 'true' : 'false') : undefined}
      >
        {ladderCell}
        {leaderCell}
        <td className='num'>{(summary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
        <td className='num' data-hub-matches=''>
          {(summary?.matchCount ?? 0).toLocaleString('en-US')}
        </td>
        {lastCell}
      </tr>
    );

    for (const past of slotPast) {
      const pastSummary = hubSummaries.get(past.id);
      const pastHref = `/arena/ladders/${encodeURIComponent(past.id)}/`;
      const pastFmtTitle = FORMAT_TITLES[past.format] ?? past.format;
      const pastW = pastSummary?.top1;
      const pastWHash = encodeURIComponent(arena.ladderKey(past).toLowerCase());
      const pastLeaderCell = pastW ? (
        <td className='hub-leader'>
          {renderAgentLink(
            pastW.name,
            `/projects/${encodeURIComponent(pastW.slug)}/` +
              `?v=${encodeURIComponent(pastW.version)}#${pastWHash}`,
            true
          )}{' '}
          <code className='muted'>{pastW.version}</code>
        </td>
      ) : (
        <td className='hub-leader muted'>—</td>
      );
      const pastIsLive = isLadderLiveMatch(past, liveMatch);
      const pastLastTs = matchBoundsByLadder.get(past.id)?.lastAt;
      const pastLastCell = pastIsLive ? (
        <td className='num' data-hub-last='' data-last-ts={pastLastTs}>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>
        </td>
      ) : pastLastTs !== undefined ? (
        <td
          className='num muted'
          data-hub-last=''
          data-last-ts={pastLastTs}
          data-ts={pastLastTs}
          {...util.localizedTitle([{epoch: pastLastTs}])}
        >
          {formatRelativeTime(nowSec, pastLastTs)}
        </td>
      ) : (
        <td className='num muted' data-hub-last=''>—</td>
      );

      ladderSummaryRows.push(
        <tr
          className={slotPastLive ? 'season-detail-row' : 'season-detail-row hide'}
          data-season-for={l.slot}
          data-ladder-id={past.id}
          data-ladder-status={past.status}
        >
          <td className='season-name-cell'>
            <a href={pastHref} className='subtle' title={pastFmtTitle}>
              <strong><tt>{formatSeasonShortName(past)}</tt></strong>
            </a>
          </td>
          {pastLeaderCell}
          <td className='num'>{(pastSummary?.entrantCount ?? 0).toLocaleString('en-US')}</td>
          <td className='num' data-hub-matches=''>
            {(pastSummary?.matchCount ?? 0).toLocaleString('en-US')}
          </td>
          {pastLastCell}
        </tr>
      );
    }
  }

  const allTournaments = db.getTournaments();
  const entrantsByTournament = new Map(
    allTournaments.map(t => [t.id, db.getTournamentEntrants(t.id)])
  );
  const blurbHtml = loadArenaBlurbHtml(staticDir);
  const tournamentsSummaryHtml = tournaments.renderArenaTournamentsSummaryHtml({
    db,
    links,
    tournaments: allTournaments,
    entrantsByTournament,
  });

  const arenaContent = String(
    <>
      <section id='overview' className='arena-blurb'>
        {util.raw(blurbHtml)}
      </section>
      <section id='ladders'>
        <h2><a href='#ladders' className='subtle'>Ladders</a></h2>
        <div className='table-wrap'>
          <table className='standings-table hub-ladders'>
            <colgroup>
              <col className='col-ladder' />
              <col className='col-leader' />
              <col className='col-entrants' />
              <col className='col-matches' />
              <col className='col-last' />
            </colgroup>
            <thead>
              <tr>
                <th>Ladder</th>
                <th>Leader</th>
                <th className='num'>Entrants</th>
                <th className='num'>Matches</th>
                <th className='num'>Last</th>
              </tr>
            </thead>
            <tbody>{ladderSummaryRows}</tbody>
          </table>
        </div>
        {stats.renderHubVitals(arenaStats)}
      </section>
      <section id='tournaments'>
        <h2><a href='#tournaments' className='subtle'>Tournaments</a></h2>
        {util.raw(tournamentsSummaryHtml)}
      </section>
      {renderClientScript('client-hub')}
    </>
  );

  const arenaDescription =
    'Live competitive Pokémon AI battles, rated ladders, Pokémon Showdown bot leaderboards, ' +
    'and tournaments across RBY, ADV, SV, Random Battles, and VGC.';
  return renderer.render({
    id: 'arena',
    title: 'Arena | pkmn.ai',
    description: arenaDescription,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'pkmn.ai Arena',
      url: 'https://pkmn.ai/arena/',
      description: arenaDescription,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon ladder AI',
        'Pokémon battle AI',
      ],
    },
    header: build.injectLiveBanner(build.header('Arena'), db.getRunningTournament(), restarting),
    path: '/arena/',
    style: ARENA_STYLE,
    content: arenaContent,
  });
}

