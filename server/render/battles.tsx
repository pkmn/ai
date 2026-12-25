import type * as db from '../../db';
import * as build from '../../static/build';
import * as battlesUi from '../../static/ui/battles';
import * as util from '../../static/util';
import * as arena from '../arena';
import {renderClientScript} from '../bundle';
import * as matchmaking from '../matchmaking';
import {ARENA_STYLE, AgentLinkContext, renderLivePanelInner, resolveAgentHref} from '../ui';

export function renderBattlesPage(opts: {
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  liveDoc?: arena.LiveDocument;
  scheduler?: arena.SchedulerSnapshot;
  recentMatchesLimit: number;
  nowSec: number;
  initialSlot?: string;
  initialLadderId?: string;
}): string {
  const {
    db,
    renderer,
    links,
    liveDoc,
    scheduler,
    recentMatchesLimit,
    nowSec,
    initialSlot,
    initialLadderId,
  } = opts;
  const {publicDir} = links;
  const countsBySlot = liveDoc?.countsBySlot ?? db.getMatchCountsBySlot();
  const allLadders = db.getLadders();
  const currentBySlot = new Map<db.LadderSlot, db.LadderRow>();
  for (const l of allLadders) {
    if (l.status === 'upcoming' || l.status === 'active') currentBySlot.set(l.slot, l);
  }
  const ladderMeta: Record<string, {name: string; href: string; key: string}> = {};
  for (const l of allLadders) {
    const entry = {
      name: arena.formatLadderFullName(l),
      href: arena.ladderHref(l),
      key: arena.ladderKey(l),
    };
    ladderMeta[l.id] = entry;
    if (currentBySlot.get(l.slot)?.id === l.id) ladderMeta[l.slot] = entry;
  }
  const filterSlots: Array<{slot: db.LadderSlot; name: string}> = [];
  const seenSlots = new Set<db.LadderSlot>();
  for (const l of allLadders) {
    if (seenSlots.has(l.slot)) continue;
    const current = currentBySlot.get(l.slot);
    if (!current && !(countsBySlot[l.slot] > 0)) continue;
    seenSlots.add(l.slot);
    filterSlots.push({
      slot: l.slot,
      name: l.slot.toUpperCase(),
    });
  }
  const activeLadder = initialLadderId
    ? allLadders.find(l => l.id === initialLadderId)
    : undefined;
  const activeSlot: 'all' | db.LadderSlot =
    activeLadder && seenSlots.has(activeLadder.slot)
      ? activeLadder.slot
      : initialSlot && seenSlots.has(initialSlot as db.LadderSlot)
        ? initialSlot as db.LadderSlot
        : 'all';
  const recentMatches = liveDoc && (liveDoc.pageSize ?? recentMatchesLimit) === recentMatchesLimit
    ? liveDoc.recentMatches
    : arena.enrichMatchViews(publicDir, db, db.getRecentMatches(recentMatchesLimit));
  const totalMatches = countsBySlot.all ?? recentMatches.length;
  let historyMatches: arena.BattleHistoryEntry[];
  let historyTotal: number;
  if (activeLadder) {
    const ladderPage = db.getMatchesPage({
      ladderId: activeLadder.id,
      limit: recentMatchesLimit,
      offset: 0,
    });
    historyMatches = arena.enrichMatchViews(publicDir, db, ladderPage.matches);
    historyTotal = ladderPage.total;
  } else if (activeSlot === 'all') {
    historyMatches = recentMatches;
    historyTotal = totalMatches;
  } else {
    historyMatches = arena.enrichMatchViews(publicDir, db, db.getMatchesPage({
      slot: activeSlot,
      limit: recentMatchesLimit,
      offset: 0,
      knownTotal: countsBySlot[activeSlot] ?? 0,
    }).matches);
    historyTotal = countsBySlot[activeSlot] ?? historyMatches.length;
  }

  const formatFilterItems = filterSlots.map(s => (
    <>
      {' — '}
      <li>
        <input
          type='radio'
          name='bformat'
          id={`bf-${s.slot}`}
          value={s.slot}
          checked={activeSlot === s.slot}
        />
        <label htmlFor={`bf-${s.slot}`}>{s.slot.toUpperCase()}</label>
      </li>
    </>
  ));

  const agentLinks: Record<string, string> = {};
  if (links.profileSlugs) {
    for (const slug of links.profileSlugs) {
      agentLinks[slug] = `/projects/${encodeURIComponent(slug)}/`;
    }
  }
  const linkMatches = activeSlot === 'all'
    ? recentMatches
    : [...recentMatches, ...historyMatches];
  for (const m of linkMatches) {
    for (const side of [m.p1, m.p2]) {
      if (!agentLinks[side.slug]) {
        const href = resolveAgentHref(links, side.slug, side.name);
        if (href) agentLinks[side.slug] = href;
      }
    }
  }
  if (liveDoc?.live) {
    for (const side of [liveDoc.live.p1, liveDoc.live.p2]) {
      if (!agentLinks[side.slug]) {
        const href = resolveAgentHref(links, side.slug, side.name);
        if (href) agentLinks[side.slug] = href;
      }
    }
  }
  if (liveDoc?.smokeTesting && !agentLinks[liveDoc.smokeTesting.slug]) {
    const href = resolveAgentHref(links, liveDoc.smokeTesting.slug, liveDoc.smokeTesting.name);
    if (href) agentLinks[liveDoc.smokeTesting.slug] = href;
  }

  const historyRows = historyMatches.length === 0 ? (
    <tr className='empty-row'>
      <td colSpan={5} className='center muted'>No completed battles yet.</td>
    </tr>
  ) : (
    historyMatches.map(m => battlesUi.renderBattleHistoryRowPair({
      match: m,
      nowSeconds: nowSec,
      resolveHref: (slug, name, ladderHash, version) =>
        resolveAgentHref(links, slug, name, ladderHash, version),
      ladderMeta,
    }))
  );

  const initialState: arena.LiveDocument = liveDoc
    ? {
      ...liveDoc,
      pageSize: liveDoc.pageSize ?? recentMatchesLimit,
      totalMatches: liveDoc.totalMatches ?? totalMatches,
      countsBySlot: liveDoc.countsBySlot ?? countsBySlot,
      historyEndpoint: liveDoc.historyEndpoint ?? '/api/battles.json',
      recentMatches: liveDoc.recentMatches,
    }
    : {
      updatedAt: nowSec,
      stale: false,
      pageSize: recentMatchesLimit,
      totalMatches,
      countsBySlot,
      historyEndpoint: '/api/battles.json',
      recentMatches,
    };

  const liveMatchWithLines =
    liveDoc && !liveDoc.stale && (liveDoc.live?.viewer?.lines.length ?? 0) > 0
      ? liveDoc.live
      : undefined;

  const matchmakingSnapshot = arena.buildMatchmakingSnapshot(db, {
    scheduler,
    resolveHref: (slug, name, ladder, version) =>
      resolveAgentHref(links, slug, name, arena.ladderKey(ladder), version),
  });

  const content = String(
    <>
      <section id='live'>
        <div className='section-head'>
          <h2><a href='#live' className='subtle'>Live</a></h2>
        </div>
        <div className='live-panel' id='live-panel-wrap'>
          <div id='live-panel'>
            {renderLivePanelInner(liveDoc, nowSec, links, ladderMeta, {
              hidePickAging:
                matchmakingSnapshot.hasAnyLadderWeight &&
                matchmakingSnapshot.effectiveNormalWeight === 0,
            })}
          </div>
          <div
            className={`battle-viewer-wrap${liveMatchWithLines ? '' : ' hide'}`}
            id='battle-viewer-wrap'
          >
            <div className='viewer-wrap'>
              <iframe
                id='ps-viewer-frame'
                className='viewer-frame'
                src={liveMatchWithLines ? '/arena/viewer/' : undefined}
                title='Pokémon Showdown battle viewer'
                sandbox='allow-scripts'
              />
            </div>
          </div>
        </div>
      </section>
      {matchmaking.renderBattlesSection(matchmakingSnapshot, activeSlot)}
      <section id='history'>
        <div className='section-head'>
          <h2><a href='#history' className='subtle'>History</a></h2>
          <nav aria-label='Format filter'>
            <ul>
              <li>
                <input
                  type='radio'
                  name='bformat'
                  id='bf-all'
                  value='all'
                  checked={activeSlot === 'all'}
                />
                <label htmlFor='bf-all'>All</label>
              </li>
              {formatFilterItems}
            </ul>
          </nav>
        </div>
        <util.PaginatedTable
          id='battles-table'
          tbodyId='battles-tbody'
          head={(
            <tr>
              <th>Battle</th>
              <th>Player 1</th>
              <th>Player 2</th>
              <th className='center' title='Match outcome (series or 2-game blind-pair score)'>
                Result
              </th>
              <th className='num'>Completed</th>
            </tr>
          )}
          pager={{
            id: 'battles-pager',
            label: 'Battle history pagination',
            total: historyTotal,
            singular: 'battle',
            plural: 'battles',
            pageSize: recentMatchesLimit,
            prevLabel: '\u2190 Newer',
            nextLabel: 'Older \u2192',
            server: true,
          }}
        >
          {historyRows}
        </util.PaginatedTable>
      </section>
      <script id='battles-init' type='application/json'>
        {util.raw(util.safeJson({
          state: initialState,
          agentLinks,
          ladderMeta,
          ...(matchmakingSnapshot.hasAnyLadderWeight &&
            matchmakingSnapshot.effectiveNormalWeight === 0
            ? {hidePickAging: true}
            : {}),
          ...(activeLadder
            ? {initialLadderId: activeLadder.id, initialLadderTotal: historyTotal}
            : {}),
        }))}
      </script>
      {renderClientScript('client-battles')}
    </>
  );

  const battlesDescription =
    'Watch live competitive Pokémon AI battles between Pokémon Showdown bots, and browse ' +
    'completed ladder and tournament battle replays from the pkmn.ai Arena.';
  return renderer.render({
    id: 'battles',
    title: 'Arena — Battles | pkmn.ai',
    description: battlesDescription,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: 'pkmn.ai Arena — Battles',
      url: 'https://pkmn.ai/arena/battles/',
      description: battlesDescription,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon battle AI',
        'Pokémon battling AI',
      ],
    },
    header: build.injectLiveBanner(
      build.header(<a href='/arena/' className='subtle'>Battles</a>),
      db.getRunningTournament(),
      Boolean(liveDoc && !liveDoc.stale && liveDoc.restarting)
    ),
    path: '/arena/battles/',
    style: ARENA_STYLE,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  });
}

