import type * as db from '../../db';
import type * as arena from '../../server/arena';

import * as ai from './ai-panel';
import * as client from './client';
import * as fmt from './format';
import * as tour from './tournaments';
import * as viewer from './viewer-bridge';

interface TournamentClientInit {
  viewerInit?: {
    lines: string[];
    p1Lines?: string[];
    p2Lines?: string[];
    p1Pokemon?: unknown[];
    p2Pokemon?: unknown[];
    live: boolean;
    side: 'p1';
  };
  pageInit: {
    tournamentId: string;
    bestOf: number;
    gamesPerMatchup: number;
    startingBankSeconds: number;
    maxTurnSeconds: number;
    isVgcTimer: boolean;
    ladderHash?: string;
    agentLinks: Record<string, string>;
    minisprites?: Record<string, [number, number]>;
    status: db.TournamentStatus;
    hasSuperfinal: boolean;
    completedGames: number;
    archiveHref?: string;
    selectedTable?: number;
    standings: tour.TournamentStandingDisplay[];
    entrants?: Array<{
      versionId: number;
      slug: string;
      name: string;
      version: string;
      submittedAt?: number;
    }>;
    crosstable: Array<{
      stage: db.TournamentGameStage;
      low: {versionId: number; wins?: number};
      high: {versionId: number; wins?: number};
      lowWins?: number;
      highWins?: number;
      ties: number;
    }>;
    broadcast?: arena.LiveBroadcast;
  };
}

interface TableClockState {
  p1?: {bankSeconds: number; syncMillis: number};
  p2?: {bankSeconds: number; syncMillis: number};
}

client.installMinispriteFallback();
client.initHpPercentToggle();

document.addEventListener('DOMContentLoaded', () => {
  const init = client.readJsonScript<TournamentClientInit>('tournament-init');
  if (!init) return;

  const {pageInit} = init;
  fmt.registerMinispriteCoords(pageInit.minisprites);
  const eventSelect = document.getElementById('event-select') as HTMLSelectElement | null;
  const liveSec = document.getElementById('live');
  let tableNavWrap = document.getElementById('table-nav-wrap');
  const seriesLeftEl = document.getElementById('series-left');
  const seriesRightEl = document.getElementById('series-right');
  let clockBarEl = document.getElementById('clock-bar');
  let broadcastAiEl = document.getElementById('broadcast-ai');
  const standingsSec = document.getElementById('standings');
  const crosstableSec = document.getElementById('crosstable');
  const gamesSec = document.getElementById('games');
  const gamesTbody = document.getElementById('games-tbody');
  const gamesArchiveMeta = document.getElementById('games-archive-meta');
  const frame = document.getElementById('ps-viewer-frame') as HTMLIFrameElement | null;

  const ensureTableNavWrap = (): HTMLElement | undefined => {
    if (tableNavWrap) return tableNavWrap;
    if (!liveSec) return undefined;
    const el = document.createElement('div');
    el.id = 'table-nav-wrap';
    const bcastEl = liveSec.querySelector('.broadcast');
    if (bcastEl) liveSec.insertBefore(el, bcastEl);
    else liveSec.prepend(el);
    tableNavWrap = el;
    return el;
  };
  const ensureClockBarEl = (): HTMLElement | undefined => {
    if (clockBarEl) return clockBarEl;
    if (!liveSec) return undefined;
    const bcastEl = liveSec.querySelector('.broadcast');
    if (!bcastEl) return undefined;
    const el = document.createElement('div');
    el.id = 'clock-bar';
    el.className = 'clock-bar hide';
    const viewerWrap = bcastEl.querySelector('.viewer-wrap');
    if (viewerWrap) bcastEl.insertBefore(el, viewerWrap);
    else bcastEl.appendChild(el);
    clockBarEl = el;
    return el;
  };
  const ensureBroadcastAiEl = (): HTMLElement | undefined => {
    if (broadcastAiEl) return broadcastAiEl;
    if (!liveSec) return undefined;
    const bcastEl = liveSec.querySelector('.broadcast');
    if (!bcastEl) return undefined;
    const el = document.createElement('div');
    el.id = 'broadcast-ai';
    el.className = 'ai-panel hide';
    const viewerWrap = bcastEl.querySelector('.viewer-wrap');
    if (viewerWrap) bcastEl.insertBefore(el, viewerWrap);
    else bcastEl.appendChild(el);
    broadcastAiEl = el;
    return el;
  };

  const tournamentId = String(pageInit.tournamentId || '');
  const bestOf = Math.max(1, Number(pageInit.bestOf) || 1);
  const isMultiGame = bestOf > 1;
  const unitPlural = isMultiGame ? 'matches' : 'games';
  const gamesPerMatchup = Number(pageInit.gamesPerMatchup) || 1;
  const startingBankSeconds = Number(pageInit.startingBankSeconds) || 150;
  const maxTurnSeconds = Number(pageInit.maxTurnSeconds) || 150;
  const baseResolver = fmt.makeMapHrefResolver(pageInit.agentLinks || {});
  const resolveHref: fmt.AgentHrefResolver = (slug, name, _hash, version) =>
    baseResolver(slug, name, pageInit.ladderHash, version);

  let status = pageInit.status || 'scheduled';
  let hasSuperfinal = Boolean(pageInit.hasSuperfinal);
  let completedGames = Number(pageInit.completedGames) || 0;
  let archiveHref = pageInit.archiveHref;
  let standings = Array.isArray(pageInit.standings) ? pageInit.standings : [];
  let crosstable = Array.isArray(pageInit.crosstable) ? pageInit.crosstable : [];
  let broadcast = pageInit.broadcast;

  const parseTableHash = (): number | undefined => {
    const m = /^#table=(\d+)$/i.exec(window.location.hash || '');
    if (!m) return undefined;
    const num = Number(m[1]);
    return Number.isInteger(num) && num >= 1 ? num : undefined;
  };
  let pendingHashTable = parseTableHash();
  let explicitTableSelection = pendingHashTable !== undefined;
  let selectedTable = Number(pageInit.selectedTable) || 1;
  let viewerReady = false;
  let pendingPayload = init.viewerInit;
  const clockStateByTable = new Map<number, TableClockState>();

  const normalizePairs = (): tour.TournamentCrosstablePairDisplay[] =>
    crosstable.map(p => ({
      stage: p.stage,
      lowVersionId: p.low.versionId,
      highVersionId: p.high.versionId,
      lowWins: p.lowWins ?? p.low.wins ?? 0,
      highWins: p.highWins ?? p.high.wins ?? 0,
      ties: p.ties || 0,
    }));

  const getTables = (): arena.BroadcastTable[] =>
    broadcast && Array.isArray(broadcast.tables) ? broadcast.tables : [];
  const getTable = (num: number): arena.BroadcastTable | undefined =>
    getTables().find(tb => tb.table === num);
  const getLiveTables = (): arena.BroadcastTable[] =>
    getTables().filter(tb => !tb.idle && tb.live !== false && Boolean(tb.p1 && tb.p2));

  const syncTableClock = (
    tb: arena.BroadcastTable | undefined,
    nowMillis: number,
    resetSync: boolean
  ) => {
    if (!tb || tb.idle || tb.live === false || !tb.p1 || !tb.p2) {
      if (tb) clockStateByTable.delete(tb.table);
      return;
    }
    const turn = tour.parseLatestTurnFromLines(tb.lines);
    if (pageInit.isVgcTimer && (turn === undefined || turn === 0)) {
      clockStateByTable.delete(tb.table);
      return;
    }
    const prev = clockStateByTable.get(tb.table) || {};
    const next: TableClockState = {};
    for (const slot of ['p1', 'p2'] as const) {
      const side = tb[slot];
      if (!side?.thinking) continue;
      const prevSide = prev[slot];
      if (
        !resetSync &&
        prevSide &&
        Math.round(prevSide.bankSeconds) === Math.round(side.bankSeconds)
      ) {
        next[slot] = prevSide;
      } else {
        next[slot] = {bankSeconds: side.bankSeconds, syncMillis: nowMillis};
      }
    }
    clockStateByTable.set(tb.table, next);
  };

  const syncAllTableClocks = (nowMillis: number, resetSync: boolean) => {
    const activeTables = new Set<number>();
    for (const tb of getTables()) {
      activeTables.add(tb.table);
      syncTableClock(tb, nowMillis, resetSync);
    }
    for (const key of clockStateByTable.keys()) {
      if (!activeTables.has(key)) clockStateByTable.delete(key);
    }
  };
  syncAllTableClocks(Date.now(), true);

  const displayedBankSeconds = (
    state: TableClockState | undefined,
    slot: 'p1' | 'p2',
    side: arena.BroadcastClock,
    nowMillis: number
  ): number => {
    const tracked = state?.[slot];
    if (!tracked) return side.bankSeconds;
    const elapsed = Math.floor((nowMillis - tracked.syncMillis) / 1000);
    return Math.max(0, tracked.bankSeconds - elapsed);
  };

  viewer.installViewerMessageBridge({
    onFrameMessage: (matchedFrame, data) => {
      if (!frame || matchedFrame !== frame) return false;
      if (data.type === 'ready') {
        viewerReady = true;
        viewer.syncFramePrefs(frame);
        if (pendingPayload) {
          viewer.postToFrame(frame, {type: 'load', ...pendingPayload});
        }
        return true;
      }
      return false;
    },
  });

  const closeLiveTeamSheet = () => {
    const drawer = document.getElementById('live-team-sheet');
    if (drawer) {
      drawer.classList.add('hide');
      drawer.dataset.openKey = '';
    }
    document.querySelectorAll(
      '#clock-bar .party-minisprites-btn, #games-tbody tr.live-game-row .party-minisprites-btn'
    ).forEach(b => b.setAttribute('aria-expanded', 'false'));
  };

  const renderClocks = (tb: arena.BroadcastTable | undefined, nowMillis = Date.now()) => {
    const bar = ensureClockBarEl();
    if (!bar) return;
    if (!tb || tb.idle || !tb.p1 || !tb.p2) {
      bar.classList.add('hide');
      bar.innerHTML = '';
      closeLiveTeamSheet();
      return;
    }
    const isLive = tb.live !== false;
    const state = isLive ? clockStateByTable.get(tb.table) : undefined;
    const p1Bank = displayedBankSeconds(state, 'p1', tb.p1, nowMillis);
    const p2Bank = displayedBankSeconds(state, 'p2', tb.p2, nowMillis);
    const p1Committed = isLive && !tb.p1.thinking && Boolean(tb.p2.thinking);
    const p2Committed = isLive && !tb.p2.thinking && Boolean(tb.p1.thinking);
    bar.classList.remove('hide');
    bar.innerHTML =
      String(tour.renderClockSide({
        slot: 'p1',
        clock: tb.p1,
        startingBankSeconds,
        maxTurnSeconds,
        committed: p1Committed,
        bankSecondsOverride: p1Bank,
      })) +
      String(tour.renderClockSide({
        slot: 'p2',
        clock: tb.p2,
        startingBankSeconds,
        maxTurnSeconds,
        committed: p2Committed,
        bankSecondsOverride: p2Bank,
      }));
  };

  const renderBroadcastAi = (tb: arena.BroadcastTable | undefined) => {
    const el = ensureBroadcastAiEl();
    if (!el) return;
    if (!tb || tb.idle || !tb.p1 || !tb.p2) {
      el.innerHTML = '';
      el.classList.add('hide');
      return;
    }
    const html = ai.renderAiPanelHtml(
      tb.p1.name,
      tb.p2.name,
      tb.p1.info,
      tb.p2.info,
      tb.winHistory,
      {metric: el.dataset.aiMetric as ai.AiChartMetric | undefined}
    );
    el.innerHTML = html;
    el.classList.toggle('hide', !html);
  };

  const renderTableNav = () => {
    const wrap = ensureTableNavWrap();
    if (!wrap) return;
    const tables = getTables();
    wrap.innerHTML = tables.length > 0
      ? String(tour.renderTableNavNode(tournamentId, tables, selectedTable))
      : '';
  };

  const showLiveTable = (
    tableNum: number,
    scroll: boolean | 'auto',
    updateHash: boolean
  ) => {
    const tables = getTables();
    if (tables.length === 0 || !liveSec) return;
    const tb = getTable(tableNum) || tables[0];
    if (!tb) return;
    if (tb.table !== selectedTable) closeLiveTeamSheet();
    selectedTable = tb.table;
    liveSec.classList.remove('hide');
    renderTableNav();
    if (seriesLeftEl) {
      if (tb.seriesLeftHtml) seriesLeftEl.innerHTML = tb.seriesLeftHtml;
      else seriesLeftEl.textContent = tb.label;
    }
    if (seriesRightEl) {
      seriesRightEl.innerHTML = tour.renderSeriesRightHtml(tb, getLiveTables());
    }
    renderClocks(tb);
    renderBroadcastAi(tb);
    const lines = Array.isArray(tb.lines) ? tb.lines : [];
    const p1Lines = Array.isArray(tb.p1Lines) ? tb.p1Lines : undefined;
    const p2Lines = Array.isArray(tb.p2Lines) ? tb.p2Lines : undefined;
    const p1Pokemon = Array.isArray(tb.p1?.pokemon) ? tb.p1.pokemon : undefined;
    const p2Pokemon = Array.isArray(tb.p2?.pokemon) ? tb.p2.pokemon : undefined;
    const isLive = !tb.idle && tb.live !== false;
    pendingPayload = {lines, p1Lines, p2Lines, p1Pokemon, p2Pokemon, live: isLive, side: 'p1'};
    if (frame && !frame.getAttribute('src')) {
      frame.setAttribute('src', '/arena/viewer/');
    }
    if (viewerReady) {
      viewer.postToFrame(frame, {type: 'load', ...pendingPayload});
    }
    if (updateHash && window.history?.replaceState) {
      const nextHash = `#table=${tb.table}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', nextHash);
      }
    }
    if (scroll) {
      liveSec.scrollIntoView({behavior: scroll === 'auto' ? 'auto' : 'smooth'});
    }
  };

  const applyTableHash = (scrollMode: boolean | 'auto') => {
    const hashNum = parseTableHash();
    if (hashNum === undefined) return;
    explicitTableSelection = true;
    if (getTable(hashNum)) {
      pendingHashTable = undefined;
      showLiveTable(hashNum, scrollMode, false);
    } else {
      pendingHashTable = hashNum;
    }
  };
  if (pendingHashTable !== undefined) applyTableHash('auto');
  window.addEventListener('hashchange', () => applyTableHash(true));

  const pageSize = fmt.TABLE_PAGE_SIZE;
  let standingsPage = 1;
  let gamesPage = 1;
  let gamesFetchSeq = 0;
  let page1Dirty = false;
  let savedPage1CompletedHtml = '';
  if (gamesTbody) {
    const initCompleted = gamesTbody.querySelectorAll('tr[data-game-id]');
    if (initCompleted.length > completedGames) completedGames = initCompleted.length;
    const initParts: string[] = [];
    initCompleted.forEach(row => {
      const cloneRow = row.cloneNode(true) as HTMLElement;
      cloneRow.classList.remove('expanded', 'hide');
      cloneRow.setAttribute('aria-expanded', 'false');
      initParts.push(cloneRow.outerHTML);
      const detail = row.nextElementSibling;
      if (detail?.classList.contains('battle-detail-row')) {
        const cloneDetail = detail.cloneNode(true) as HTMLElement;
        cloneDetail.classList.add('hide');
        initParts.push(cloneDetail.outerHTML);
      }
    });
    savedPage1CompletedHtml = initParts.join('');
  }

  const entrantSubmittedByVer = new Map<number, number>();
  for (const e of pageInit.entrants ?? []) {
    if (e.versionId && e.submittedAt) entrantSubmittedByVer.set(e.versionId, e.submittedAt);
  }

  const renderStandings = () => {
    if (standingsSec) {
      const h2Link = standingsSec.querySelector('h2 a');
      if (h2Link) h2Link.textContent = status === 'scheduled' ? 'Entrants' : 'Standings';
    }
    if (gamesSec) gamesSec.classList.toggle('hide', status === 'scheduled');
    const bodyEl = document.getElementById('standings-body');
    if (!bodyEl || standings.length === 0) return;

    const pairs = normalizePairs();
    const rrPairs = pairs.filter(p => p.stage !== 'Superfinal');
    const sfParts = new Set<number>();
    for (const p of pairs) {
      if (p.stage === 'Superfinal') {
        sfParts.add(p.lowVersionId);
        sfParts.add(p.highVersionId);
      }
    }
    const enrichedStandings = standings.map(e => ({
      ...e,
      submittedAt: e.submittedAt ?? entrantSubmittedByVer.get(e.versionId),
    }));
    const qual = status === 'running' && standings.length > 2
      ? tour.computeRoundRobinQualification(
        enrichedStandings,
        rrPairs,
        gamesPerMatchup,
        sfParts.size > 0 ? sfParts : undefined
      )
      : new Map<number, tour.RoundRobinQualification>();

    bodyEl.innerHTML = String(
      tour.renderStandingsBodyInner({
        status,
        bestOf,
        gamesPerMatchup,
        standings: enrichedStandings,
        hasSuperfinal,
        qualification: qual,
        liveTables: getLiveTables(),
        resolveHref,
        page: standingsPage,
        pageSize,
      })
    );
    const pagerState = client.updateTablePager(
      document.getElementById('standings-pager'),
      standingsPage,
      standings.length,
      pageSize
    );
    standingsPage = pagerState.page;
  };

  const renderCrosstable = () => {
    const bodyEl = document.getElementById('crosstable-body');
    if (!bodyEl || !crosstableSec) return;
    const order = standings.length >= 2 ? standings : (pageInit.entrants ?? []);
    const res = tour.renderCrosstableBodyInner({
      bestOf,
      entrants: order,
      pairs: normalizePairs(),
      liveTables: getLiveTables(),
      resolveHref,
    });
    crosstableSec.classList.toggle('hide', res.isEmpty);
    bodyEl.innerHTML = String(res.node);
  };

  const buildLiveGameRowEl = (tb: arena.BroadcastTable): HTMLTableRowElement => {
    const tmp = document.createElement('tbody');
    tmp.innerHTML = String(tour.renderTournamentLiveGameRow({tb, resolveHref}));
    return tmp.firstElementChild as HTMLTableRowElement;
  };

  const buildCompletedGameRowEl = (
    g: tour.TournamentGameDisplay,
    nowSeconds: number
  ): [HTMLTableRowElement, HTMLTableRowElement] => {
    const tmp = document.createElement('tbody');
    tmp.innerHTML = String(
      tour.renderTournamentCompletedGameRowPair({game: g, bestOf, nowSeconds, resolveHref})
    );
    return [tmp.children[0] as HTMLTableRowElement, tmp.children[1] as HTMLTableRowElement];
  };

  const getGamesPaginationCounts = () => {
    const liveCount = getLiveTables().length;
    const total = liveCount + completedGames;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {liveCount, total, totalPages};
  };

  const updateGamesPagerControls = () => {
    const {total} = getGamesPaginationCounts();
    const state = client.updateTablePager(
      document.getElementById('games-pager'),
      gamesPage,
      total,
      pageSize
    );
    gamesPage = state.page;
  };

  const applyPage1Visibility = () => {
    if (!gamesTbody) return;
    const rows = Array.from(
      gamesTbody.querySelectorAll('tr:not(.empty-row):not(.battle-detail-row)')
    );
    rows.forEach((row, idx) => {
      const hidden = idx >= pageSize;
      row.classList.toggle('hide', hidden);
      const detail = row.nextElementSibling;
      if (detail && detail.classList.contains('battle-detail-row') && hidden) {
        detail.classList.add('hide');
        row.classList.remove('expanded');
        row.setAttribute('aria-expanded', 'false');
      }
    });
    updateGamesPagerControls();
  };

  const trimPage1CompletedRows = () => {
    if (!gamesTbody) return;
    const completedRows = Array.from(gamesTbody.querySelectorAll('tr[data-game-id]'));
    for (let i = pageSize; i < completedRows.length; i++) {
      const row = completedRows[i];
      const detail = row.nextElementSibling;
      if (detail?.classList.contains('battle-detail-row')) detail.remove();
      row.remove();
    }
  };

  const renderArchiveMeta = () => {
    const countStr = completedGames.toLocaleString('en-US');
    const completedLabel = document.querySelector('label[for="gtab-completed"]');
    if (completedLabel) completedLabel.textContent = `Completed (${countStr})`;
    if (!gamesArchiveMeta) return;
    const archive = archiveHref
      ? {
        href: archiveHref,
        name: decodeURIComponent(
          archiveHref.split('/').pop() || `${tournamentId}-replays.tar.zst`
        ),
      }
      : undefined;
    gamesArchiveMeta.innerHTML = String(
      tour.renderTournamentArchiveMetaInner({
        tournamentId,
        status,
        completedGames,
        unitPlural,
        archive,
      })
    );
  };

  const loadGamesPage = async (targetPage: number, scrollGames: boolean) => {
    if (!gamesTbody) return;
    const {totalPages} = getGamesPaginationCounts();
    gamesPage = Math.max(1, Math.min(totalPages, targetPage));
    const seq = ++gamesFetchSeq;
    updateGamesPagerControls();

    const liveTbs = getLiveTables();
    const liveCount = liveTbs.length;
    const start = (gamesPage - 1) * pageSize;
    const end = start + pageSize;
    const pageLive = liveTbs.slice(start, end);

    if (gamesPage === 1 && !page1Dirty) {
      const frag = document.createDocumentFragment();
      for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
      gamesTbody.innerHTML = '';
      gamesTbody.appendChild(frag);
      if (savedPage1CompletedHtml) {
        gamesTbody.insertAdjacentHTML('beforeend', savedPage1CompletedHtml);
      } else if (gamesTbody.children.length === 0) {
        gamesTbody.innerHTML =
          '<tr class="empty-row"><td colspan="7" class="center muted">' +
          `No completed ${unitPlural} yet.</td></tr>`;
      }
      applyPage1Visibility();
      if (scrollGames && gamesSec) gamesSec.scrollIntoView();
      return;
    }

    const compOffset = gamesPage === 1 ? 0 : Math.max(0, start - liveCount);
    const compLimit = gamesPage === 1
      ? pageSize
      : Math.max(0, end - liveCount) - compOffset;

    if (compLimit <= 0) {
      const frag = document.createDocumentFragment();
      for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
      gamesTbody.innerHTML = '';
      gamesTbody.appendChild(frag);
      if (gamesTbody.children.length === 0) {
        gamesTbody.innerHTML =
          '<tr class="empty-row"><td colspan="7" class="center muted">' +
          `No completed ${unitPlural} yet.</td></tr>`;
      }
      updateGamesPagerControls();
      if (scrollGames && gamesSec) gamesSec.scrollIntoView();
      return;
    }

    try {
      const qs = liveCount === 0
        ? `?page=${gamesPage}&limit=${pageSize}`
        : `?offset=${compOffset}&limit=${compLimit}`;
      const res = await fetch(
        `/api/tournaments/${encodeURIComponent(tournamentId)}/games.json${qs}`,
        {cache: 'no-cache', headers: {Accept: 'application/json'}}
      );
      if (!res.ok) return;
      const data = await res.json() as {
        total?: number;
        games?: tour.TournamentGameDisplay[];
        minisprites?: Record<string, [number, number]>;
      };
      if (seq !== gamesFetchSeq) return;
      fmt.registerMinispriteCoords(data.minisprites);
      if (typeof data.total === 'number') {
        completedGames = data.total;
        renderArchiveMeta();
      }
      const nowSeconds = Math.floor(Date.now() / 1000);
      const frag = document.createDocumentFragment();
      for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
      const fetched = Array.isArray(data.games) ? data.games : [];
      const fetchedParts: string[] = [];
      for (const g of fetched) {
        const pair = buildCompletedGameRowEl(g, nowSeconds);
        if (gamesPage === 1) fetchedParts.push(pair[0].outerHTML, pair[1].outerHTML);
        frag.appendChild(pair[0]);
        frag.appendChild(pair[1]);
      }
      gamesTbody.innerHTML = '';
      if (frag.childNodes.length === 0) {
        gamesTbody.innerHTML =
          '<tr class="empty-row"><td colspan="7" class="center muted">' +
          `No completed ${unitPlural} yet.</td></tr>`;
      } else {
        gamesTbody.appendChild(frag);
      }
      if (gamesPage === 1) {
        page1Dirty = false;
        savedPage1CompletedHtml = fetchedParts.join('');
        applyPage1Visibility();
      } else {
        updateGamesPagerControls();
      }
      if (scrollGames && gamesSec) gamesSec.scrollIntoView();
    } catch {}
  };

  const syncLiveGameRows = () => {
    if (!gamesTbody) return;
    if (gamesPage !== 1) {
      updateGamesPagerControls();
      return;
    }
    gamesTbody.querySelectorAll('tr.live-game-row').forEach(el => el.remove());
    const liveTbs = getLiveTables();
    if (liveTbs.length > 0) {
      const emptyRow = gamesTbody.querySelector('.empty-row');
      if (emptyRow) emptyRow.remove();
      const frag = document.createDocumentFragment();
      for (const tb of liveTbs) frag.appendChild(buildLiveGameRowEl(tb));
      gamesTbody.insertBefore(frag, gamesTbody.firstChild);
    } else if (gamesTbody.children.length === 0) {
      gamesTbody.innerHTML =
        '<tr class="empty-row"><td colspan="7" class="center muted">' +
        `No completed ${unitPlural} yet.</td></tr>`;
    }
    applyPage1Visibility();
  };

  const prependCompletedGameRow = (g: tour.TournamentGameDisplay | undefined) => {
    if (!gamesTbody || !g?.id) return;
    if (gamesPage !== 1) {
      page1Dirty = true;
      updateGamesPagerControls();
      return;
    }
    let existing: Element | undefined;
    gamesTbody.querySelectorAll('tr[data-game-id]').forEach(row => {
      if (row.getAttribute('data-game-id') === g.id) existing = row;
    });
    if (existing) {
      const games = Array.isArray(g.games) ? g.games : [];
      const logUrls = games.map((gm, idx) => gm.logHref || (idx === 0 ? g.logHref : '') || '');
      if (logUrls.some(Boolean)) {
        const detail = existing.nextElementSibling;
        if (detail?.classList.contains('battle-detail-row')) {
          const slot = detail.querySelector('.battle-detail');
          if (slot && !slot.getAttribute('data-g1-log')) {
            slot.setAttribute('data-match-id', g.id);
            slot.setAttribute('data-p1-name', g.p1.name);
            slot.setAttribute('data-p2-name', g.p2.name);
            logUrls.forEach((u, idx) => {
              if (u) slot.setAttribute(`data-g${idx + 1}-log`, u);
            });
            if (isMultiGame || games.length > 1) {
              slot.setAttribute('data-total-games', String(games.length));
              slot.setAttribute('data-same-seats', '1');
            } else {
              slot.setAttribute('data-single-game', '1');
            }
            page1Dirty = true;
          }
        }
      }
      return;
    }
    const emptyRow = gamesTbody.querySelector('.empty-row');
    if (emptyRow) emptyRow.remove();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const pair = buildCompletedGameRowEl(g, nowSeconds);
    let anchor = gamesTbody.firstElementChild;
    while (anchor?.classList.contains('live-game-row')) {
      anchor = anchor.nextElementSibling;
    }
    gamesTbody.insertBefore(pair[1], anchor);
    gamesTbody.insertBefore(pair[0], pair[1]);
    trimPage1CompletedRows();
    page1Dirty = true;
    applyPage1Visibility();
  };

  if (liveSec) {
    liveSec.addEventListener('change', ev => {
      const target = ev.target instanceof Element ? ev.target : undefined;
      const radio = target?.closest('input[data-table-num]');
      if (!radio) return;
      const num = Number(radio.getAttribute('data-table-num')) || 1;
      explicitTableSelection = true;
      pendingHashTable = undefined;
      showLiveTable(num, false, true);
    });
    client.bindHorizontalArrowNav(() => (
      liveSec.classList.contains('hide')
        ? undefined
        : liveSec.querySelector('#table-nav-wrap nav[aria-label="Broadcast table"]')
    ));
  }

  if (gamesTbody) {
    gamesTbody.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target instanceof Element ? ev.target : undefined;
      const row = target?.closest('tr.battle-row');
      if (row && target === row) {
        ev.preventDefault();
        viewer.toggleBattleRow(row);
      }
    });
  }

  document.addEventListener('click', ev => {
    const target = ev.target instanceof Element ? ev.target : undefined;
    if (!target) return;
    if (target.closest('#standings-pager-prev')) {
      if (standingsPage > 1) {
        standingsPage--;
        renderStandings();
      }
      return;
    }
    if (target.closest('#standings-pager-next')) {
      standingsPage++;
      renderStandings();
      return;
    }
    if (target.closest('#games-pager-prev')) {
      if (gamesPage > 1) loadGamesPage(gamesPage - 1, true).catch(() => {});
      return;
    }
    if (target.closest('#games-pager-next')) {
      loadGamesPage(gamesPage + 1, true).catch(() => {});
      return;
    }
    const liveBtn = target.closest('[data-live-table]');
    if (liveBtn) {
      ev.preventDefault();
      const num = Number(liveBtn.getAttribute('data-live-table')) || 1;
      explicitTableSelection = true;
      pendingHashTable = undefined;
      showLiveTable(num, true, true);
      return;
    }

    const replayLink = target.closest('a[data-replay-log]');
    if (replayLink) {
      const detailRow = replayLink.closest('tr.battle-detail-row');
      const slot = detailRow?.querySelector<HTMLElement>(
        '.battle-detail[data-match-id]'
      );
      if (slot) {
        ev.preventDefault();
        const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
        viewer.loadRowReplay(slot, gNum).catch(() => {});
        return;
      }
    }

    const copyPasteBtn = target.closest('.copy-pokepaste-btn');
    if (copyPasteBtn) {
      ev.preventDefault();
      const txt = copyPasteBtn.getAttribute('data-pokepaste') || '';
      client.copyToClipboard(txt).then(ok => {
        if (!ok) return;
        copyPasteBtn.textContent = 'Copied ✓';
        setTimeout(() => { copyPasteBtn.textContent = 'Copy Team'; }, 1200);
      }).catch(() => {});
      return;
    }

    const closeSheetBtn = target.closest('.close-team-sheet-btn');
    if (closeSheetBtn) {
      ev.preventDefault();
      const drawer = closeSheetBtn.closest<HTMLElement>('.team-sheet-drawer');
      if (drawer) {
        drawer.classList.add('hide');
        drawer.dataset.openKey = '';
        const parentRow = drawer.closest('tr.battle-detail-row');
        if (parentRow?.previousElementSibling) {
          parentRow.previousElementSibling
            .querySelectorAll('.party-minisprites-btn')
            .forEach(b => b.setAttribute('aria-expanded', 'false'));
        } else {
          closeLiveTeamSheet();
        }
      }
      return;
    }

    const teamBtn = target.closest('.party-minisprites-btn');
    if (teamBtn) {
      ev.preventDefault();
      const packed = teamBtn.getAttribute('data-team-packed') || '';
      const owner = teamBtn.getAttribute('data-team-owner') || 'Team';
      const scope = teamBtn.getAttribute('data-team-scope') || 'row';
      const slot = teamBtn.getAttribute('data-team-slot') || '';
      const openKey = `${slot}:${owner}:${packed}`;
      if (scope === 'live') {
        const tbAttr = teamBtn.getAttribute('data-team-table');
        const tbNum = tbAttr ? Number(tbAttr) : undefined;
        if (tbNum && tbNum !== selectedTable && getTable(tbNum)) {
          explicitTableSelection = true;
          showLiveTable(tbNum, false, true);
        }
        const drawer = document.getElementById('live-team-sheet');
        if (drawer) {
          const same = !drawer.classList.contains('hide') && drawer.dataset.openKey === openKey;
          closeLiveTeamSheet();
          if (!same) {
            drawer.innerHTML = String(tour.renderTeamSheetNode(owner, packed) ?? '');
            drawer.dataset.openKey = openKey;
            drawer.classList.remove('hide');
            teamBtn.setAttribute('aria-expanded', 'true');
            if (teamBtn.closest('#games-tbody') && liveSec) {
              liveSec.scrollIntoView({behavior: 'smooth', block: 'nearest'});
            }
          }
        }
        return;
      }
      const row = teamBtn.closest('tr.battle-row');
      const detail = row?.nextElementSibling;
      const drawer = detail?.querySelector<HTMLElement>('.team-sheet-drawer');
      if (row && detail && drawer) {
        const same = !detail.classList.contains('hide') &&
          !drawer.classList.contains('hide') &&
          drawer.dataset.openKey === openKey;
        row.querySelectorAll('.party-minisprites-btn')
          .forEach(b => b.setAttribute('aria-expanded', 'false'));
        if (same) {
          drawer.classList.add('hide');
          drawer.dataset.openKey = '';
        } else {
          drawer.innerHTML = String(tour.renderTeamSheetNode(owner, packed) ?? '');
          drawer.dataset.openKey = openKey;
          drawer.classList.remove('hide');
          teamBtn.setAttribute('aria-expanded', 'true');
          viewer.toggleBattleRow(row, true);
        }
      }
      return;
    }

    const usageTh = target.closest('.usage-table th.sortable');
    if (usageTh) {
      const tbl = usageTh.closest('table');
      const tbody = tbl?.querySelector('tbody');
      if (tbl && tbody) {
        const col = Number(usageTh.getAttribute('data-ucol'));
        const isNum = usageTh.getAttribute('data-utype') === 'num';
        const prevCol = Number(tbl.dataset.sortCol || '-1');
        const prevAsc = tbl.dataset.sortAsc === '1';
        const asc = prevCol === col ? !prevAsc : !isNum;
        tbl.dataset.sortCol = String(col);
        tbl.dataset.sortAsc = asc ? '1' : '0';
        const rows = Array.from(tbody.querySelectorAll('tr'));
        rows.sort((a, b) => {
          const av = (a.children[col] as HTMLElement | undefined)?.dataset.val || '';
          const bv = (b.children[col] as HTMLElement | undefined)?.dataset.val || '';
          const cmp = isNum ? Number(av) - Number(bv) : av.localeCompare(bv);
          return asc ? cmp : -cmp;
        });
        rows.forEach(r => tbody.appendChild(r));
      }
      return;
    }

    if (target.closest('a')) return;
    const gameRow = target.closest('#games-tbody tr.battle-row');
    if (gameRow) viewer.toggleBattleRow(gameRow);
  });

  document.addEventListener('change', ev => {
    const target = ev.target instanceof Element ? ev.target : undefined;
    if (!target) return;
    const stStage = target.closest('input[data-standings-stage]');
    if (stStage) {
      const val = stStage.getAttribute('data-standings-stage');
      document.getElementById('standings-rr')?.classList.toggle('hide', val !== 'rr');
      document.getElementById('standings-sf')?.classList.toggle('hide', val !== 'sf');
      return;
    }
    const gTab = target.closest('input[data-games-tab]');
    if (gTab) {
      const val = gTab.getAttribute('data-games-tab');
      for (const k of ['completed', 'upcoming', 'usage']) {
        const pane = document.getElementById(`games-tab-${k}`);
        if (pane) {
          const show = k === val;
          pane.classList.toggle('hide', !show);
        }
      }
    }
  });

  setInterval(() => {
    const state = clockStateByTable.get(selectedTable);
    if (!state) return;
    const nowMillis = Date.now();
    for (const slot of ['p1', 'p2'] as const) {
      const side = state[slot];
      if (!side) continue;
      const clockEl = document.getElementById(`clock-${slot}`);
      if (!clockEl) continue;
      const elapsed = Math.floor((nowMillis - side.syncMillis) / 1000);
      const rem = Math.max(0, Math.round(side.bankSeconds - elapsed));
      clockEl.textContent = tour.formatClockMmSs(rem);
      const pillEl = document.getElementById(`clock-pill-${slot}`);
      if (pillEl) {
        pillEl.title = `${rem}s remaining in ${startingBankSeconds}s bank (currently thinking)`;
      }
    }
  }, 1000);

  if (eventSelect) {
    eventSelect.addEventListener('change', () => {
      if (eventSelect.value) window.location.href = eventSelect.value;
    });
  }

  if (typeof EventSource !== 'undefined' && tournamentId && status !== 'completed') {
    const es = new EventSource(
      `/api/tournaments/${encodeURIComponent(tournamentId)}/stream`
    );

    const pickTargetTable = (): number => {
      const cur = getTable(selectedTable);
      const liveTbs = getLiveTables();
      const keepCur = cur && (explicitTableSelection || (!cur.idle && cur.live !== false));
      return keepCur ? selectedTable : (liveTbs[0]?.table ?? getTables()[0]?.table ?? 1);
    };

    client.onJsonEvent<{
      status?: db.TournamentStatus;
      completedGames?: number;
      archiveHref?: string;
      standings?: tour.TournamentStandingDisplay[];
      crosstable?: typeof crosstable;
      broadcast?: arena.LiveBroadcast;
      games?: tour.TournamentGameDisplay[];
      minisprites?: Record<string, [number, number]>;
    }>(es, 'snapshot', doc => {
      fmt.registerMinispriteCoords(doc.minisprites);
      status = doc.status || status;
      completedGames = Number(doc.completedGames) || 0;
      archiveHref = doc.archiveHref;
      if (Array.isArray(doc.standings)) standings = doc.standings;
      if (Array.isArray(doc.crosstable)) crosstable = doc.crosstable;
      broadcast = doc.broadcast;
      syncAllTableClocks(Date.now(), false);
      if (
        crosstable.some(c => c.stage === 'Superfinal') ||
        (Array.isArray(doc.games) && doc.games.some(g => g.stage === 'Superfinal')) ||
        getLiveTables().some(tb => tb.stage === 'Superfinal')
      ) {
        hasSuperfinal = true;
      }
      if (Array.isArray(doc.games)) {
        for (let i = Math.min(doc.games.length, pageSize) - 1; i >= 0; i--) {
          prependCompletedGameRow(doc.games[i]);
        }
      }
      syncLiveGameRows();
      renderArchiveMeta();
      renderStandings();
      renderCrosstable();

      if (broadcast && getTables().length > 0) {
        if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
          const hashNum = pendingHashTable;
          pendingHashTable = undefined;
          showLiveTable(hashNum, 'auto', false);
        } else {
          showLiveTable(pickTargetTable(), false, false);
        }
      } else if (liveSec) {
        liveSec.classList.add('hide');
        renderClocks(undefined);
        renderBroadcastAi(undefined);
      }

      if (status === 'completed' && !broadcast) es.close();
    });

    client.onJsonEvent<arena.LiveBroadcast & {
      minisprites?: Record<string, [number, number]>;
    }>(es, 'broadcast', nextBroadcast => {
      fmt.registerMinispriteCoords(nextBroadcast.minisprites);
      broadcast = nextBroadcast;
      syncAllTableClocks(Date.now(), false);
      if (getLiveTables().some(tb => tb.stage === 'Superfinal')) hasSuperfinal = true;
      syncLiveGameRows();
      renderStandings();
      renderCrosstable();
      if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
        const hashNum = pendingHashTable;
        pendingHashTable = undefined;
        showLiveTable(hashNum, 'auto', false);
      } else {
        showLiveTable(pickTargetTable(), false, false);
      }
    });

    client.onJsonEvent<{
      broadcast?: arena.LiveBroadcast;
      table?: arena.BroadcastTable;
      minisprites?: Record<string, [number, number]>;
    }>(es, 'table-load', data => {
      fmt.registerMinispriteCoords(data.minisprites);
      if (data.broadcast) broadcast = data.broadcast;
      const loaded = data.table;
      const nowMillis = Date.now();
      syncAllTableClocks(nowMillis, false);
      if (loaded) {
        syncTableClock(getTable(loaded.table) || loaded, nowMillis, true);
        if (loaded.stage === 'Superfinal') hasSuperfinal = true;
      }
      syncLiveGameRows();
      renderStandings();
      renderCrosstable();
      if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
        const hashNum = pendingHashTable;
        pendingHashTable = undefined;
        showLiveTable(hashNum, 'auto', false);
      } else {
        const cur = getTable(selectedTable);
        const wasHidden = !liveSec || liveSec.classList.contains('hide');
        const curInactive = !cur || cur.idle || cur.live === false;
        const canSwitchToLoaded = Boolean(
          loaded &&
          (loaded.table === selectedTable ||
            wasHidden ||
            (curInactive && !explicitTableSelection))
        );
        if (canSwitchToLoaded && loaded) showLiveTable(loaded.table, false, false);
        else renderTableNav();
      }
    });

    client.onJsonEvent<{
      table: number;
      lines?: string[];
      p1Lines?: string[];
      p2Lines?: string[];
      p1?: arena.BroadcastTable['p1'];
      p2?: arena.BroadcastTable['p2'];
      winHistory?: arena.WinHistoryPoint[];
      live?: boolean;
      updatedAt?: number;
    }>(es, 'table-append', data => {
      if (!broadcast || !Array.isArray(broadcast.tables)) return;
      const tb = getTable(data.table);
      if (!tb) return;
      const newLines = Array.isArray(data.lines) ? data.lines : [];
      const newP1Lines = Array.isArray(data.p1Lines) ? data.p1Lines : undefined;
      const newP2Lines = Array.isArray(data.p2Lines) ? data.p2Lines : undefined;
      tb.lines = (Array.isArray(tb.lines) ? tb.lines : []).concat(newLines).slice(-10000);
      if (newP1Lines) {
        tb.p1Lines = (Array.isArray(tb.p1Lines) ? tb.p1Lines : [])
          .concat(newP1Lines)
          .slice(-10000);
      }
      if (newP2Lines) {
        tb.p2Lines = (Array.isArray(tb.p2Lines) ? tb.p2Lines : [])
          .concat(newP2Lines)
          .slice(-10000);
      }
      if (data.p1) tb.p1 = data.p1;
      if (data.p2) tb.p2 = data.p2;
      if (Array.isArray(data.winHistory)) tb.winHistory = data.winHistory;
      if (typeof data.live === 'boolean') tb.live = data.live;
      if (data.updatedAt) tb.updatedAt = data.updatedAt;
      const nowMillis = Date.now();
      syncTableClock(tb, nowMillis, newLines.length > 0);

      if (gamesTbody) {
        const liveRow = gamesTbody.querySelector(
          `tr.live-game-row[data-live-game-table="${tb.table}"]`
        );
        if (liveRow) {
          const turn = tour.parseLatestTurnFromLines(tb.lines);
          if (turn !== undefined) {
            const tip = `Spectate live on ${tb.label} (Turn ${turn})`;
            liveRow.querySelectorAll('[data-live-table]').forEach(el => {
              el.setAttribute('title', tip);
            });
          }
        }
      }

      if (tb.table === selectedTable) {
        if (tb.p1 && tb.p2) {
          renderClocks(tb, nowMillis);
          renderBroadcastAi(tb);
        }
        const p1Pokemon = Array.isArray(tb.p1?.pokemon) ? tb.p1.pokemon : undefined;
        const p2Pokemon = Array.isArray(tb.p2?.pokemon) ? tb.p2.pokemon : undefined;
        if (pendingPayload && Array.isArray(pendingPayload.lines)) {
          pendingPayload.lines = tb.lines;
          pendingPayload.p1Lines = tb.p1Lines;
          pendingPayload.p2Lines = tb.p2Lines;
          pendingPayload.p1Pokemon = p1Pokemon;
          pendingPayload.p2Pokemon = p2Pokemon;
          pendingPayload.live = tb.live !== false;
        }
        if (viewerReady && newLines.length > 0) {
          viewer.postToFrame(frame, {
            type: 'append',
            lines: newLines,
            p1Lines: newP1Lines,
            p2Lines: newP2Lines,
            p1Pokemon,
            p2Pokemon,
          });
        }
      }
    });

    client.onJsonEvent<{broadcast?: arena.LiveBroadcast; table?: number}>(
      es,
      'table-idle',
      data => {
        if (data.broadcast) broadcast = data.broadcast;
        syncAllTableClocks(Date.now(), false);
        syncLiveGameRows();
        renderStandings();
        renderCrosstable();
        renderTableNav();
        if (data.table === selectedTable) {
          renderClocks(undefined);
          renderBroadcastAi(undefined);
          const tb = getTable(selectedTable);
          if (seriesRightEl && tb) {
            seriesRightEl.innerHTML = tour.renderSeriesRightHtml(tb, getLiveTables());
          }
        }
      }
    );

    es.addEventListener('broadcast-end', ev => {
      try {
        const data = JSON.parse(ev.data) as {status?: db.TournamentStatus};
        if (data.status) status = data.status;
      } catch {}
      broadcast = undefined;
      clockStateByTable.clear();
      renderClocks(undefined);
      renderBroadcastAi(undefined);
      if (liveSec) liveSec.classList.add('hide');
      syncLiveGameRows();
      renderArchiveMeta();
      renderStandings();
      renderCrosstable();
      renderTableNav();
      if (status === 'completed') es.close();
    });

    client.onJsonEvent<{
      status?: db.TournamentStatus;
      completedGames?: number;
      archiveHref?: string;
      standings?: tour.TournamentStandingDisplay[];
      crosstable?: typeof crosstable;
      broadcast?: arena.LiveBroadcast;
      game?: tour.TournamentGameDisplay;
      minisprites?: Record<string, [number, number]>;
    }>(es, 'game-complete', data => {
      fmt.registerMinispriteCoords(data.minisprites);
      if (data.status) status = data.status;
      if (data.completedGames !== undefined) completedGames = Number(data.completedGames) || 0;
      if (data.archiveHref !== undefined) archiveHref = data.archiveHref;
      if (Array.isArray(data.standings)) standings = data.standings;
      if (Array.isArray(data.crosstable)) crosstable = data.crosstable;
      broadcast = data.broadcast;
      const nowMillis = Date.now();
      syncAllTableClocks(nowMillis, false);
      if (data.game?.stage === 'Superfinal') hasSuperfinal = true;

      syncLiveGameRows();
      if (data.game) prependCompletedGameRow(data.game);
      renderArchiveMeta();
      renderStandings();
      renderCrosstable();
      renderTableNav();

      const tb = getTable(selectedTable);
      if (tb?.p1 && tb.p2 && !tb.idle) {
        renderClocks(tb, nowMillis);
        renderBroadcastAi(tb);
        if (seriesRightEl) {
          seriesRightEl.innerHTML = tour.renderSeriesRightHtml(tb, getLiveTables());
        }
      } else {
        renderClocks(undefined);
        renderBroadcastAi(undefined);
      }

      if (status === 'completed' && !broadcast) es.close();
    });

    client.onJsonEvent<{status?: db.TournamentStatus; archiveHref?: string}>(es, 'status', data => {
      if (data.status) status = data.status;
      if (data.archiveHref !== undefined) archiveHref = data.archiveHref;
      renderArchiveMeta();
      renderStandings();
      if (status === 'completed' && !broadcast) es.close();
    });
  }
});
