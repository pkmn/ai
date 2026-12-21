import * as fs from 'fs';

import {AVATARS_DIR, isEntryRanked} from '../db';
import type * as db from '../db';
import {Renderer, header, injectLiveBanner} from '../static/build';
import * as util from '../static/util';

import {renderClientScript} from './bundle';
import {
  AgentProfileDocument,
  AgentProfileLadderPayload,
  buildAgentProfileComparePayload,
  buildAgentProfileDocument,
  buildAgentProfileLadderPayload,
  buildLadderProfileBundle,
  buildSlotProfileBundle,
  computeLadderKeys,
} from './profile/bundles';
import {
  AgentProfileComparePayload,
  CompareMatchRecord,
  CompareSharedOpponent,
  LadderProfileClientData,
} from './profile/stats';
import {buildProjectMetaRows, renderTournamentsSection} from './profile/views';
import * as render from './ui';

export type {ResolvedAgentLogo} from './ui';
export const resolveAgentLogo = render.resolveAgentLogo;
export {
  buildAgentProfileComparePayload,
  buildAgentProfileDocument,
  buildAgentProfileLadderPayload,
};
export type {
  AgentProfileComparePayload,
  AgentProfileDocument,
  AgentProfileLadderPayload,
  CompareMatchRecord,
  CompareSharedOpponent,
};

const PROFILE_STYLE = fs.readFileSync(util.root('static', 'style', 'profile.css'), 'utf8');

function formatList(items: readonly string[]): string {
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function describeAgentProfile(opts: {
  agent: Pick<db.AgentRow, 'name'>;
  activeEntries: readonly db.ActiveEntryView[];
  orderedSlots: readonly db.LadderSlot[];
  tournamentCount: number;
}): string {
  const {agent, activeEntries, orderedSlots, tournamentCount} = opts;
  const bestBySlot = new Map<db.LadderSlot, db.ActiveEntryView>();
  for (const e of activeEntries) {
    if (e.ladderStatus === 'upcoming' || e.matches <= 0) continue;
    const prev = bestBySlot.get(e.slot);
    if (
      !prev ||
      (isEntryRanked(e) && !isEntryRanked(prev)) ||
      (isEntryRanked(e) === isEntryRanked(prev) && e.elo > prev.elo)
    ) {
      bestBySlot.set(e.slot, e);
    }
  }
  const activeSummary = Array.from(bestBySlot.values()).sort((a, b) => {
    const ar = isEntryRanked(a) ? 0 : 1;
    const br = isEntryRanked(b) ? 0 : 1;
    if (ar !== br) return ar - br;
    if (
      a.rankCurrent !== undefined &&
      b.rankCurrent !== undefined &&
      a.rankCurrent !== b.rankCurrent
    ) {
      return a.rankCurrent - b.rankCurrent;
    }
    return b.elo - a.elo || a.slot.localeCompare(b.slot);
  });
  if (activeSummary.length > 0) {
    const shown = activeSummary.slice(0, 3).map(e => {
      const slot = e.slot.toUpperCase();
      const elo = Math.round(e.elo);
      return isEntryRanked(e) && e.rankCurrent !== undefined
        ? `#${e.rankCurrent} in ${slot} (${elo} Elo)`
        : `${slot} (${elo} Elo)`;
    });
    const list = activeSummary.length > 3 ? shown.join(', ') : formatList(shown);
    if (activeSummary.length > 3) {
      return (
        `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ${list} ` +
        `across ${activeSummary.length} ladders.`
      );
    }
    const tail = activeSummary.length === 1
      ? 'with rating history, head-to-head matchups, and battle replays.'
      : 'with rating history and battle replays.';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ` +
      `${list}, ${tail}`
    );
  }
  if (orderedSlots.length > 0) {
    const noun = orderedSlots.length === 1 ? 'ladder' : 'ladders';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai across ` +
      `${formatList(orderedSlots.map(s => s.toUpperCase()))} ${noun}, with rating history, ` +
      'head-to-head matchups, and battle replays.'
    );
  }
  if (tournamentCount > 0) {
    const noun = tournamentCount === 1 ? 'tournament' : 'tournaments';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ` +
      `${tournamentCount} Arena ${noun}, standings, and battle history.`
    );
  }
  return (
    `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai, with ` +
    'Arena ladder ratings, tournament results, and battle history.'
  );
}

export function renderAgentProfileHtml(opts: {
  db: db.Database;
  renderer: Renderer;
  agent: db.AgentRow;
  links: render.AgentLinkContext;
  avatarsDir?: string;
  liveTournament?: {id: string; name: string};
  wikiHref?: string;
  nowSec: number;
}): string {
  const {
    db,
    renderer,
    agent,
    links,
    avatarsDir = AVATARS_DIR,
    liveTournament,
    wikiHref,
    nowSec,
  } = opts;
  const {projectMeta, logoSizes} = links;

  const ladders = db.getAgentParticipatedLadders(agent.id);
  const resolvedLogo = resolveAgentLogo(agent, avatarsDir);
  const logoHref = resolvedLogo?.href;
  const logoSize = logoSizes?.get(agent.name);
  const logoStyle = logoSize
    ? {'--logo-w': logoSize.width, '--logo-h': logoSize.height}
    : undefined;
  const renderLogoImg = (className: string, src: string) => (
    <img
      className={className}
      src={src}
      alt={agent.name}
      width={logoSize?.width}
      height={logoSize?.height}
      style={logoStyle}
      fetchpriority='high'
      decoding='async'
    />
  );
  // Pre-resolved light/dark SVG variants avoid `<img>` evaluating `@media (prefers-color-scheme)`
  // against the OS instead of `data-theme` (and WebKit SVG bitmap caching across theme changes).
  const logoNode = resolvedLogo?.lightHref && resolvedLogo.darkHref
    ? (
      <>
        {renderLogoImg('project-logo project-logo-light', resolvedLogo.lightHref)}
        {renderLogoImg('project-logo project-logo-dark', resolvedLogo.darkHref)}
      </>
    )
    : logoHref
      ? renderLogoImg('project-logo', logoHref)
      : undefined;
  // Omit `<link rel="preload">` for themed SVGs so browsers do not warn about preloading the
  // inactive theme variant; both `<img>` tags stay tiny and carry `fetchpriority="high"`.
  const preloadImages = logoHref && !resolvedLogo?.lightHref ? [logoHref] : undefined;

  const meta = projectMeta.get(agent.name);
  const siteLink = meta?.site ? (
    <a href={meta.site} className='subtle' title='Project Homepage'>
      {util.raw(util.EXT_ICON)}
    </a>
  ) : undefined;
  const profileHeader = injectLiveBanner(
    header(<>{agent.name}{siteLink}</>),
    liveTournament
  );

  const tournamentEntries = db.getTournamentEntriesForAgent(agent.id);
  const tournamentsSection = renderTournamentsSection(tournamentEntries);

  if (ladders.length === 0) {
    const statusNote = agent.status === 'pending' ? 'Pending qualification' : 'No active entries';
    const content = (
      <>
        {logoNode}

        <section id='overview'>
          <div className='grid-2'>
            <table className='kv'>
              {buildProjectMetaRows(db, agent, meta, undefined, wikiHref)}
            </table>

            <table className='kv'>
              <tr>
                <td><strong>Rank</strong></td>
                <td id='stat-rank'><span className='muted'>— ({statusNote})</span></td>
              </tr>
              <tr>
                <td><strong>Elo</strong></td>
                <td id='stat-elo'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>GXE</strong></td>
                <td id='stat-gxe'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>Matches</strong></td>
                <td id='stat-record'>
                  <span
                    className='muted'
                    title={render.formatMatchRecordTooltip({ww: 0, wt: 0, split: 0, tl: 0, ll: 0})}
                  >
                    0–0–0
                  </span>
                </td>
              </tr>
              <tr>
                <td><strong>Telemetry</strong></td>
                <td id='stat-telemetry'><span className='muted'>—</span></td>
              </tr>
            </table>
          </div>
        </section>

        {tournamentsSection}

        <p className='empty-state muted'>No <a href='/arena/'>Arena</a> ladder entries yet.</p>

        {tournamentEntries.length > util.TABLE_PAGE_SIZE &&
          renderClientScript('client-pager')}
      </>
    );
    return renderer.render({
      id: 'agent-profile',
      title: `${agent.name} | pkmn.ai`,
      description: describeAgentProfile({
        agent,
        activeEntries: [],
        orderedSlots: [],
        tournamentCount: tournamentEntries.length,
      }),
      header: profileHeader,
      path: `/projects/${agent.slug}/`,
      style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
      preloadImages,
      content,
    });
  }

  const ladderKeys = computeLadderKeys(ladders);
  const defaultLadder = ladders[0];
  const slotOrder: readonly db.LadderSlot[] = ['rby', 'adv', 'sv', 'rand', 'vgc'];
  const slotLaddersMap = new Map<db.LadderSlot, db.LadderRow[]>();
  const slotSeasonsMap = new Map<
    db.LadderSlot,
    Array<{key: string; id: string; name: string; status: db.LadderStatus}>
  >();
  for (let i = 0; i < ladders.length; i++) {
    const l = ladders[i];
    const rowList = slotLaddersMap.get(l.slot) ?? [];
    rowList.push(l);
    slotLaddersMap.set(l.slot, rowList);
    const list = slotSeasonsMap.get(l.slot) ?? [];
    list.push({key: ladderKeys[i], id: l.id, name: l.name, status: l.status});
    slotSeasonsMap.set(l.slot, list);
  }
  const orderedSlots = Array.from(slotSeasonsMap.keys()).sort((a, b) => {
    const ai = slotOrder.indexOf(a);
    const bi = slotOrder.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.localeCompare(b);
  });
  const slotSeasons: Record<
    string,
    Array<{key: string; id: string; name: string; status: db.LadderStatus}>
  > = {};
  for (const s of orderedSlots) {
    const list = slotSeasonsMap.get(s)!;
    if (list.length > 1) {
      slotSeasons[s] = [
        {key: s, id: s, name: 'All', status: list[0].status},
        ...list,
      ];
    } else {
      slotSeasons[s] = list;
    }
  }

  const formatNavParts: util.Child[] = [];
  for (let i = 0; i < orderedSlots.length; i++) {
    const slot = orderedSlots[i];
    if (i > 0) formatNavParts.push(' — ');
    formatNavParts.push(
      <li>
        <input
          type='radio'
          name='slot'
          id={`lad-${slot}`}
          value={slot}
          checked={slot === defaultLadder.slot}
        />
        <label htmlFor={`lad-${slot}`}>{slot.toUpperCase()}</label>
      </li>
    );
  }
  const defaultSlotSeasons = slotSeasons[defaultLadder.slot];
  const defaultLadderKey = defaultSlotSeasons[0].key;
  const defaultSlotLadders = slotLaddersMap.get(defaultLadder.slot)!;
  const showInitialSeasonPicker =
    defaultSlotSeasons.length > 1 ||
    defaultSlotSeasons[0].name.toLowerCase() !== defaultLadder.slot;

  // Hybrid SSR: render only the default ladder into the initial HTML payload; non-default ladders
  // load lazily via `GET /projects/:slug/ladders/:key.json` when selected or opened via `#<key>`.
  const defaultBundle = defaultSlotLadders.length > 1
    ? buildSlotProfileBundle({
      db,
      agent,
      slot: defaultLadder.slot,
      seasons: defaultSlotLadders,
      isDefault: true,
      links,
      nowSec,
    })
    : buildLadderProfileBundle({
      db,
      agent,
      ladder: ladders[0],
      ladderKey: defaultLadderKey,
      isDefault: true,
      links,
      nowSec,
    });
  const latestArtifact = ladders.length > 1
    ? db.getLatestAgentLadderArtifact(agent.id)
    : defaultBundle.latestEntry;
  const profileDataMap: Record<string, LadderProfileClientData> = {
    [defaultLadderKey]: defaultBundle.clientData,
  };
  const initialData = defaultBundle.clientData;
  const initStats = initialData.vstats.all;
  const content = (
    <>
      {logoNode}
      <div className='controls-bar'>
        <nav aria-label='Format'>
          <ul>{formatNavParts}</ul>
        </nav>
        <div
          id='controls-pickers'
          className={
            showInitialSeasonPicker || initialData.multiVersion
              ? 'controls-pickers'
              : 'controls-pickers hide'
          }
        >
          <div
            id='season-picker'
            className={showInitialSeasonPicker ? 'ver-picker' : 'ver-picker hide'}
          >
            <label htmlFor='season-select' className='muted'>Ruleset</label>
            <select id='season-select' className='min-select' aria-label='Ruleset'>
              {defaultSlotSeasons.map(s => (
                <option value={s.key} selected={s.key === defaultLadderKey}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div
            id='ver-picker'
            className={initialData.multiVersion ? 'ver-picker' : 'ver-picker hide'}
          >
            <label htmlFor='ver-select' className='muted'>Version</label>
            <select id='ver-select' className='min-select' aria-label='Version'>
              {util.raw(initialData.optionsHtml)}
            </select>
          </div>
        </div>
      </div>

      <section id='overview'>
        <div className='grid-2'>
          <table className='kv'>
            {buildProjectMetaRows(db, agent, meta, latestArtifact, wikiHref)}
          </table>

          <table className='kv'>
            <tr>
              <td><strong>Rank</strong></td>
              <td id='stat-rank'>{util.raw(initStats.rank)}</td>
            </tr>
            <tr><td><strong>Elo</strong></td><td id='stat-elo'>{util.raw(initStats.elo)}</td></tr>
            <tr><td><strong>GXE</strong></td><td id='stat-gxe'>{util.raw(initStats.gxe)}</td></tr>
            <tr>
              <td><strong>Matches</strong></td>
              <td id='stat-record'>{util.raw(initStats.record)}</td>
            </tr>
            <tr>
              <td><strong>Telemetry</strong></td>
              <td id='stat-telemetry'>{util.raw(initStats.telemetry)}</td>
            </tr>
          </table>
        </div>

        <div
          id='profile-peak'
          className={initStats.peak ? 'table-wrap peak-wrap' : 'table-wrap peak-wrap hide'}
        >
          <table>
            <thead>
              <tr>
                <th>Best Rank</th>
                <th className='center'>Peak Elo</th>
                <th className='num'>Peak GXE</th>
              </tr>
            </thead>
            <tbody id='peak-tbody'>{util.raw(initStats.peak)}</tbody>
          </table>
        </div>

        <div
          id='profile-career-grid'
          className={
            !initStats.streak && !initialData.reign.all
              ? 'profile-career-grid hide'
              : initStats.streak && initialData.reign.all
                ? 'profile-career-grid two-col'
                : 'profile-career-grid'
          }
        >
          <div
            id='profile-streaks'
            className={initStats.streak ? 'table-wrap streaks' : 'table-wrap streaks hide'}
          >
            <table>
              <thead>
                <tr>
                  <th>Streaks</th>
                  <th className='num' title='Consecutive matches without a loss (W or T)'>
                    Unbeaten
                  </th>
                  <th className='num' title='Consecutive matches without a win (L or T)'>
                    Winless
                  </th>
                  <th className='num' title='Consecutive outright wins (2–0 or 1.5–0.5)'>Win</th>
                  <th className='num' title='Consecutive outright losses (0–2 or 0.5–1.5)'>
                    Loss
                  </th>
                </tr>
              </thead>
              <tbody id='streaks-tbody'>{util.raw(initStats.streak)}</tbody>
            </table>
          </div>

          <div className={initialData.reign.all ? 'table-wrap reign' : 'table-wrap reign hide'}>
            <table>
              <thead>
                <tr>
                  <th>Reign</th>
                  <th className='num'>Current</th>
                  <th className='num'>Longest</th>
                  <th className='num'>Total</th>
                </tr>
              </thead>
              <tbody id='reign-tbody'>
                {util.raw(initialData.reign.all)}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {tournamentsSection}

      <section id='versions'>
        <h2><a href='#versions' className='subtle'>Versions</a></h2>
        {defaultBundle.versionsPane}
      </section>

      <section id='pool' className={initialData.pool.all ? undefined : 'hide'}>
        <h2><a href='#pool' className='subtle'>Team Pool</a></h2>
        <div id='profile-pool'>{util.raw(initialData.pool.all)}</div>
      </section>

      <section id='matchups' className={defaultBundle.matchupsEmpty ? 'hide' : undefined}>
        <div className='matches-header'>
          <h2><a href='#matchups' className='subtle'>Head-to-Head</a></h2>
          <div
            id='cmp-picker'
            className={initialData.hasCompare ? 'ver-picker' : 'ver-picker hide'}
          >
            <label htmlFor='cmp-select' className='muted'>Compare</label>
            <select id='cmp-select' className='min-select' aria-label='Compare'>
              {util.raw(initialData.compareOptionsHtml)}
            </select>
          </div>
        </div>
        <p id='cmp-summary' className='cmp-summary muted hide' />
        {defaultBundle.matchupsPane}
      </section>

      <section id='matches'>
        <div className='matches-header'>
          <h2><a href='#matches' className='subtle'>Matches</a></h2>
          <div className='ver-picker'>
            <label htmlFor='opp-select' className='muted'>Opponent</label>
            <select id='opp-select' className='min-select' aria-label='Opponent'>
              {util.raw(initialData.oppOptionsHtml)}
            </select>
          </div>
        </div>
        {defaultBundle.matchesPane}
      </section>

      <script id='profile-init' type='application/json'>
        {util.raw(util.safeJson({
          profileData: profileDataMap,
          defaultLadderKey,
          slotSeasons,
          agentSlug: agent.slug,
          agentLinks: defaultBundle.agentLinks,
        }))}
      </script>
      {renderClientScript('client-profile')}
    </>
  );

  const activeEntries = db.getActiveEntriesForAgent(agent.id);
  return renderer.render({
    id: 'agent-profile',
    title: `${agent.name} | pkmn.ai`,
    description: describeAgentProfile({
      agent,
      activeEntries,
      orderedSlots,
      tournamentCount: tournamentEntries.length,
    }),
    header: profileHeader,
    path: `/projects/${agent.slug}/`,
    style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    preloadImages,
    content,
  });
}
