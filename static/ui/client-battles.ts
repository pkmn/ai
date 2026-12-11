import type * as arena from '../../server/arena';

import type {AiChartMetric} from './ai-panel';
import * as battles from './battles';
import * as fmt from './format';
import * as viewer from './viewer-bridge';

interface BattlesBootstrap {
  state: arena.LiveDocument;
  agentLinks: Record<string, string>;
  ladderMeta: Record<string, battles.LadderMetaEntry>;
  restartBannerText: string;
  hidePickAging?: boolean;
  initialLadderId?: string;
  initialLadderTotal?: number;
}

interface ShownLiveMatch extends arena.LiveMatch {
  ended?: boolean;
  seekEnd?: boolean;
}

fmt.initHpPercentToggle();

document.addEventListener('DOMContentLoaded', () => {
  const init = fmt.readJsonScript<BattlesBootstrap>('battles-init');
  if (!init) return;

  let state: arena.LiveDocument = init.state;
  const agentLinks = init.agentLinks;
  const ladderMeta = init.ladderMeta;
  const restartBannerText = init.restartBannerText;
  const hidePickAging = Boolean(init.hidePickAging);
  const resolveHref = fmt.makeMapHrefResolver(agentLinks);

  const livePanelWrap = document.getElementById('live-panel-wrap');
  const livePanel = document.getElementById('live-panel');
  const battleViewerWrap = document.getElementById('battle-viewer-wrap');
  const liveViewerFrame = document.getElementById('ps-viewer-frame') as HTMLIFrameElement | null;
  const tbody = document.getElementById('battles-tbody');
  const pager = document.getElementById('battles-pager');
  const prevBtn = document.getElementById('battles-pager-prev');
  const nextBtn = document.getElementById('battles-pager-next');
  const radios = document.querySelectorAll<HTMLInputElement>('input[name="bformat"]');
  const pageSize = state.pageSize || fmt.TABLE_PAGE_SIZE;
  const historyEndpoint = state.historyEndpoint || '/api/battles.json';
  const checkedFmt = document.querySelector<HTMLInputElement>('input[name="bformat"]:checked');
  let currentFmt = checkedFmt ? checkedFmt.value : 'all';
  let currentLadderId = init.initialLadderId || '';
  let currentLadderTotal = init.initialLadderTotal;
  let currentPage = 1;
  let fetchSeq = 0;
  let liveViewerReady = false;
  let viewerPlaybackState = 'waiting';
  let viewerLoaded = false;

  const hasViewerLines = (l: arena.LiveMatch | undefined): boolean =>
    Boolean(l?.viewer && Array.isArray(l.viewer.lines) && l.viewer.lines.length > 0);
  const sameLiveGame = (a: arena.LiveMatch | undefined, b: arena.LiveMatch | undefined): boolean =>
    Boolean(a && a.matchId === b?.matchId && a.game === b.game);

  let shownLive: ShownLiveMatch | undefined =
    !state.stale && hasViewerLines(state.live) && state.live
      ? {...state.live, ended: false, seekEnd: true}
      : undefined;
  let replayLocked = false;
  let deferredMatches: arena.BattleHistoryEntry[] = [];
  let sentLineCount = 0;
  let sentP1Count = 0;
  let sentP2Count = 0;
  let sentEnd = false;

  const ensureLiveViewer = () => {
    if (liveViewerFrame && !liveViewerFrame.getAttribute('src')) {
      liveViewerFrame.setAttribute('src', '/arena/viewer/');
    }
  };

  const loadShownIntoViewer = () => {
    if (!shownLive?.viewer) return;
    if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
    ensureLiveViewer();
    const v = shownLive.viewer;
    const lines = Array.isArray(v.lines) ? v.lines : [];
    const p1Lines = Array.isArray(v.p1?.lines) ? v.p1.lines : undefined;
    const p2Lines = Array.isArray(v.p2?.lines) ? v.p2.lines : undefined;
    viewerPlaybackState = 'waiting';
    viewerLoaded = false;
    sentLineCount = lines.length;
    sentP1Count = p1Lines ? p1Lines.length : 0;
    sentP2Count = p2Lines ? p2Lines.length : 0;
    sentEnd = false;
    if (!liveViewerReady) return;
    viewer.postToFrame(liveViewerFrame, {
      type: 'load',
      lines,
      p1Lines,
      p2Lines,
      p1Pokemon: v.p1?.pokemon,
      p2Pokemon: v.p2?.pokemon,
      live: true,
      seekEnd: shownLive.seekEnd !== false,
      side: 'p1',
    });
    if (shownLive.ended) {
      viewer.postToFrame(liveViewerFrame, {type: 'end'});
      sentEnd = true;
    }
  };

  const appendShownToViewer = () => {
    if (!shownLive?.viewer) return;
    if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
    ensureLiveViewer();
    const v = shownLive.viewer;
    const lines = Array.isArray(v.lines) ? v.lines : [];
    const p1Lines = Array.isArray(v.p1?.lines) ? v.p1.lines : undefined;
    const p2Lines = Array.isArray(v.p2?.lines) ? v.p2.lines : undefined;
    if (liveViewerReady && lines.length > sentLineCount) {
      viewer.postToFrame(liveViewerFrame, {
        type: 'append',
        lines: lines.slice(sentLineCount),
        p1Lines: p1Lines ? p1Lines.slice(sentP1Count) : undefined,
        p2Lines: p2Lines ? p2Lines.slice(sentP2Count) : undefined,
        p1Pokemon: v.p1?.pokemon,
        p2Pokemon: v.p2?.pokemon,
      });
    }
    sentLineCount = lines.length;
    sentP1Count = p1Lines ? p1Lines.length : 0;
    sentP2Count = p2Lines ? p2Lines.length : 0;
    if (shownLive.ended && liveViewerReady && !sentEnd) {
      viewer.postToFrame(liveViewerFrame, {type: 'end'});
      sentEnd = true;
    }
  };

  const endShownViewer = () => {
    if (!shownLive) return;
    shownLive.ended = true;
    if (liveViewerReady && !sentEnd) {
      viewer.postToFrame(liveViewerFrame, {type: 'end'});
      sentEnd = true;
    }
  };

  const clearLiveViewer = () => {
    const hadBattle = sentLineCount > 0 || Boolean(shownLive);
    shownLive = undefined;
    viewerPlaybackState = 'waiting';
    viewerLoaded = false;
    sentLineCount = 0;
    sentP1Count = 0;
    sentP2Count = 0;
    sentEnd = false;
    if (battleViewerWrap) battleViewerWrap.classList.add('hide');
    if (liveViewerReady && hadBattle) {
      viewer.postToFrame(liveViewerFrame, {type: 'load', lines: []});
    }
  };

  const renderMatchPairElements = (
    m: arena.BattleHistoryEntry,
    nowSeconds: number,
    expanded: boolean
  ): [HTMLTableRowElement, HTMLTableRowElement] => {
    const tmp = document.createElement('tbody');
    tmp.innerHTML = String(
      battles.renderBattleHistoryRowPair({match: m, nowSeconds, ladderMeta, resolveHref, expanded})
    );
    const tr = tmp.children[0] as HTMLTableRowElement;
    const detailTr = tmp.children[1] as HTMLTableRowElement;
    if (expanded) {
      const slot = detailTr.querySelector<HTMLElement>(
        '.battle-detail[data-match-id]'
      );
      if (slot) viewer.loadRowReplay(slot, 1).catch(() => {});
    }
    return [tr, detailTr];
  };

  const updatePager = (page: number, total: number) => {
    fmt.updateTablePager(pager, page, total, pageSize);
  };

  const trimHistoryRows = () => {
    if (!tbody) return;
    const summaryRows = tbody.querySelectorAll('tr.battle-row');
    for (let i = summaryRows.length - 1; i >= pageSize; i--) {
      const row = summaryRows[i];
      if (row.classList.contains('expanded')) continue;
      const detail = row.nextElementSibling;
      if (detail?.classList.contains('battle-detail-row')) detail.remove();
      row.remove();
    }
  };

  const refreshTimestamps = (nowSeconds: number) => {
    fmt.refreshRelativeTimestamps(tbody, nowSeconds);
  };

  const shouldDeferMatch = (m: arena.BattleHistoryEntry | undefined): boolean => Boolean(
    m?.id && shownLive?.matchId === m.id && viewerPlaybackState !== 'finished'
  );

  const matchesFilter = (m: arena.BattleHistoryEntry, slotFmt: string, ladderId: string): boolean =>
    ladderId ? m.ladderId === ladderId : (slotFmt === 'all' || m.slot === slotFmt);

  const deferredCountFor = (slotFmt: string, ladderId = ''): number =>
    deferredMatches.filter(m => matchesFilter(m, slotFmt, ladderId)).length;

  const refreshCurrentPagerCount = () => {
    const hidden = deferredCountFor(currentFmt, currentLadderId);
    if (currentLadderId) {
      if (currentLadderTotal !== undefined) {
        updatePager(currentPage, Math.max(0, currentLadderTotal - hidden));
      }
      return;
    }
    const counts = state.countsBySlot;
    if (currentFmt === 'all') {
      const total = counts?.all !== undefined
        ? counts.all
        : (state.totalMatches ?? state.recentMatches.length);
      updatePager(currentPage, Math.max(0, total - hidden));
    } else if (counts?.[currentFmt] !== undefined) {
      updatePager(currentPage, Math.max(0, counts[currentFmt] - hidden));
    }
  };

  const prependMatchIfVisible = (m: arena.BattleHistoryEntry | undefined, nowSeconds: number) => {
    if (!m?.id) return;
    if (shouldDeferMatch(m)) {
      if (!deferredMatches.some(existing => existing.id === m.id)) {
        deferredMatches.push(m);
      }
      if (Array.isArray(state.recentMatches)) {
        state.recentMatches = state.recentMatches.filter(existing => existing.id !== m.id);
      }
      return;
    }
    if (!Array.isArray(state.recentMatches)) state.recentMatches = [];
    if (!state.recentMatches.some(existing => existing.id === m.id)) {
      const idx = state.recentMatches.findIndex(
        existing => (existing.completedAt || 0) <= (m.completedAt || 0)
      );
      if (idx === -1) state.recentMatches.push(m);
      else state.recentMatches.splice(idx, 0, m);
      if (state.recentMatches.length > pageSize) {
        state.recentMatches.length = pageSize;
      }
    }
    if (
      tbody &&
      currentPage === 1 &&
      matchesFilter(m, currentFmt, currentLadderId) &&
      !document.getElementById(m.id)
    ) {
      if (currentLadderId && currentLadderTotal !== undefined) currentLadderTotal++;
      const emptyRow = tbody.querySelector('.empty-row');
      if (emptyRow) emptyRow.remove();
      const existingRows = Array.from(tbody.querySelectorAll('tr.battle-row'));
      const mTs = m.completedAt || 0;
      let beforeRow: Element | undefined;
      let newerCount = 0;
      for (const row of existingRows) {
        const td = row.querySelector('td[data-ts]');
        const rowTs = td ? Number(td.getAttribute('data-ts')) : 0;
        if (rowTs <= mTs) {
          beforeRow = row;
          break;
        }
        newerCount++;
      }
      if (newerCount < pageSize) {
        const pair = renderMatchPairElements(m, nowSeconds, false);
        if (beforeRow) {
          tbody.insertBefore(pair[1], beforeRow);
          tbody.insertBefore(pair[0], pair[1]);
        } else {
          tbody.appendChild(pair[0]);
          tbody.appendChild(pair[1]);
        }
        trimHistoryRows();
      }
    }
  };

  const flushDeferredMatches = (nowSeconds: number) => {
    if (deferredMatches.length === 0) return;
    const pending = deferredMatches;
    deferredMatches = [];
    for (const m of pending) {
      prependMatchIfVisible(m, nowSeconds);
    }
    refreshCurrentPagerCount();
    refreshTimestamps(nowSeconds);
  };

  const renderFocusLockedLive = () => {
    if (!livePanel || !shownLive) return;
    if (livePanelWrap) livePanelWrap.classList.add('replay-locked');
    const {tickerInfoHtml, btnLabel, replayHeadHtml} = battles.renderFocusLockedParts({
      state,
      shownLive,
      viewerPlaybackState,
      hasViewerLines,
      ladderMeta,
      resolveHref,
    });
    const existingInfo = livePanel.querySelector('.live-ticker-info');
    const existingBtn = livePanel.querySelector('#live-return-btn');
    const existingHead = livePanel.querySelector('.live-replay-head');
    if (existingInfo && existingBtn && existingHead) {
      if (existingInfo.innerHTML !== tickerInfoHtml) existingInfo.innerHTML = tickerInfoHtml;
      if (existingBtn.textContent !== btnLabel) existingBtn.textContent = btnLabel;
      if (existingHead.innerHTML !== replayHeadHtml) existingHead.innerHTML = replayHeadHtml;
    } else {
      livePanel.innerHTML =
        '<div class="live-ticker">' +
          `<div class="live-ticker-info">${tickerInfoHtml}</div>` +
          '<button type="button" class="live-ticker-btn" id="live-return-btn"></button>' +
        '</div>' +
        `<div class="live-replay-head">${replayHeadHtml}</div>`;
      const btn = livePanel.querySelector('#live-return-btn');
      if (btn) btn.textContent = btnLabel;
    }
    if (battleViewerWrap) battleViewerWrap.classList.remove('hide');
  };

  const lockShownReplay = () => {
    endShownViewer();
    replayLocked = true;
    renderFocusLockedLive();
  };

  const renderLive = (nowSeconds: number) => {
    if (!livePanel) return;
    if (!state.live || state.stale) {
      if (!state.stale && shownLive && (replayLocked || viewerLoaded)) {
        lockShownReplay();
        return;
      }
      replayLocked = false;
      clearLiveViewer();
      if (livePanelWrap) livePanelWrap.classList.remove('replay-locked');
      livePanel.innerHTML = String(
        battles.renderLivePanelInnerNode({liveDoc: state, nowSeconds, resolveHref, ladderMeta})
      );
      flushDeferredMatches(nowSeconds);
      return;
    }

    const l = state.live;
    if (replayLocked && shownLive) {
      lockShownReplay();
      return;
    }

    if (hasViewerLines(l)) {
      if (!shownLive) {
        shownLive = {...l, ended: false, seekEnd: true};
        loadShownIntoViewer();
      } else if (sameLiveGame(shownLive, l)) {
        const prevLen = shownLive.viewer && Array.isArray(shownLive.viewer.lines)
          ? shownLive.viewer.lines.length
          : 0;
        shownLive = {...l, ended: false, seekEnd: shownLive.seekEnd};
        if (l.viewer && l.viewer.lines.length < prevLen) {
          loadShownIntoViewer();
        } else {
          appendShownToViewer();
        }
      } else if (viewerLoaded) {
        lockShownReplay();
        return;
      } else {
        shownLive = {...l, ended: false, seekEnd: true};
        loadShownIntoViewer();
      }
    } else if (shownLive && viewerLoaded) {
      lockShownReplay();
      return;
    } else {
      clearLiveViewer();
      flushDeferredMatches(nowSeconds);
    }

    if (livePanelWrap) livePanelWrap.classList.remove('replay-locked');
    const prevAiPanel = livePanel.querySelector<HTMLElement>('.ai-panel');
    const liveAiMetric = prevAiPanel?.dataset.aiMetric as AiChartMetric | undefined;
    livePanel.innerHTML = String(
      battles.renderLivePanelInnerNode({
        liveDoc: state,
        nowSeconds,
        resolveHref,
        ladderMeta,
        hidePickAging,
        aiMetric: liveAiMetric,
      })
    );
  };

  const returnToLive = (forceSeekEnd = false) => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const prevMatchId = shownLive?.matchId;
    replayLocked = false;
    if (!state.stale && hasViewerLines(state.live) && state.live) {
      const sameMatch = Boolean(prevMatchId && state.live.matchId === prevMatchId);
      shownLive = {...state.live, ended: false, seekEnd: forceSeekEnd || !sameMatch};
      loadShownIntoViewer();
    } else {
      clearLiveViewer();
    }
    flushDeferredMatches(nowSeconds);
    renderLive(nowSeconds);
  };

  const needsReturnToLive = (): boolean => {
    if (replayLocked) return true;
    if (!shownLive) return false;
    const liveMatch = !state.stale ? state.live : undefined;
    return !hasViewerLines(liveMatch) || !sameLiveGame(shownLive, liveMatch);
  };

  const catchUpAfterBackground = () => {
    if (needsReturnToLive()) {
      returnToLive(true);
      return;
    }
    if (!shownLive) return;
    shownLive.seekEnd = true;
    if (liveViewerReady) {
      viewer.postToFrame(liveViewerFrame, {type: 'seekEnd'});
    }
  };

  viewer.installViewerMessageBridge({
    onFrameMessage: (matchedFrame, data) => {
      if (!liveViewerFrame || matchedFrame !== liveViewerFrame) return false;
      if (data.type === 'playback') {
        const prevPlayback = viewerPlaybackState;
        viewerPlaybackState = typeof data.state === 'string' ? data.state : 'waiting';
        if (shownLive && viewerPlaybackState !== 'waiting') viewerLoaded = true;
        if (viewerPlaybackState === 'finished') {
          flushDeferredMatches(Math.floor(Date.now() / 1000));
        }
        if (replayLocked && prevPlayback !== viewerPlaybackState) {
          renderLive(Math.floor(Date.now() / 1000));
        }
        return true;
      }
      if (data.type === 'ready') {
        liveViewerReady = true;
        viewer.syncFramePrefs(liveViewerFrame);
        if (shownLive) loadShownIntoViewer();
        return true;
      }
      return false;
    },
  });

  if (livePanel) {
    livePanel.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      if (target?.closest?.('#live-return-btn')) returnToLive();
    });
  }

  viewer.bindBattleTableInteractions(tbody);

  const renderHistoryList = (matches: readonly arena.BattleHistoryEntry[], nowSeconds: number) => {
    if (!tbody) return;
    const expandedIds = new Set<string>();
    tbody.querySelectorAll('tr.battle-row.expanded').forEach(r => {
      if (r.id) expandedIds.add(r.id);
    });
    if (!matches || matches.length === 0) {
      tbody.innerHTML =
        '<tr class="empty-row"><td colspan="5" class="center muted">' +
        'No completed battles yet.</td></tr>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const m of matches) {
      const pair = renderMatchPairElements(m, nowSeconds, expandedIds.has(m.id));
      frag.appendChild(pair[0]);
      frag.appendChild(pair[1]);
    }
    tbody.innerHTML = '';
    tbody.appendChild(frag);
  };

  const loadHistoryPage = async (slotFmt: string, page: number, scrollHistory: boolean) => {
    currentFmt = slotFmt;
    currentPage = page;
    const ladderId = currentLadderId;
    const seq = ++fetchSeq;
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (!ladderId && slotFmt === 'all' && page === 1 && Array.isArray(state.recentMatches)) {
      renderHistoryList(state.recentMatches, nowSeconds);
      refreshCurrentPagerCount();
      if (scrollHistory) document.getElementById('history')?.scrollIntoView();
      return;
    }

    try {
      const filterParam = ladderId
        ? `ladder=${encodeURIComponent(ladderId)}`
        : `slot=${encodeURIComponent(slotFmt)}`;
      const qs = `?${filterParam}&page=${page}&limit=${pageSize}`;
      const res = await fetch(historyEndpoint + qs, {
        cache: 'no-cache',
        headers: {Accept: 'application/json'},
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = await res.json() as {
        countsBySlot?: Record<string, number>;
        matches?: arena.BattleHistoryEntry[];
        page?: number;
        total?: number;
      };
      if (seq !== fetchSeq) return;
      if (data.countsBySlot) state.countsBySlot = data.countsBySlot;
      if (ladderId) currentLadderTotal = data.total ?? 0;
      const fetched = Array.isArray(data.matches) ? data.matches : [];
      const visible: arena.BattleHistoryEntry[] = [];
      for (const m of fetched) {
        if (shouldDeferMatch(m)) {
          if (!deferredMatches.some(existing => existing.id === m.id)) deferredMatches.push(m);
          continue;
        }
        visible.push(m);
      }
      renderHistoryList(visible, Math.floor(Date.now() / 1000));
      updatePager(
        data.page || page,
        Math.max(0, (data.total || 0) - deferredCountFor(slotFmt, ladderId))
      );
      if (scrollHistory) document.getElementById('history')?.scrollIntoView();
    } catch {
      if (seq !== fetchSeq) return;
      if (page === 1 && Array.isArray(state.recentMatches)) {
        const filtered = state.recentMatches.filter(m => matchesFilter(m, slotFmt, ladderId));
        renderHistoryList(filtered, nowSeconds);
        const deferred = deferredCountFor(slotFmt, ladderId);
        const fallbackTotal = ladderId
          ? Math.max(0, (currentLadderTotal ?? filtered.length) - deferred)
          : state.countsBySlot?.[slotFmt] !== undefined
            ? Math.max(0, state.countsBySlot[slotFmt] - deferred)
            : filtered.length;
        updatePager(1, fallbackTotal);
        if (scrollHistory) document.getElementById('history')?.scrollIntoView();
      }
    }
  };

  const syncSlotUrl = (slotFmt: string) => {
    if (!history.replaceState) return;
    const url = new URL(location.href);
    url.searchParams.delete('ladder');
    if (slotFmt && slotFmt !== 'all') url.searchParams.set('slot', slotFmt);
    else url.searchParams.delete('slot');
    let hash = url.hash;
    if (hash && hash.length > 1) {
      try {
        const hashId = decodeURIComponent(hash.slice(1));
        const hashRadio = document.getElementById(`bf-${hashId}`) as HTMLInputElement | null;
        if (hashRadio?.tagName === 'INPUT' && hashRadio.name === 'bformat') {
          hash = '#history';
        }
      } catch {}
    }
    history.replaceState(null, '', url.pathname + url.search + hash);
  };

  const selectSlotFilter = (slotFmt: string) => {
    currentLadderId = '';
    currentLadderTotal = undefined;
    syncSlotUrl(slotFmt);
    loadHistoryPage(slotFmt, 1, false).catch(() => {});
  };

  radios.forEach(r => {
    r.addEventListener('change', () => {
      selectSlotFilter(r.value);
    });
    r.addEventListener('click', () => {
      if (currentLadderId && r.checked && r.value === currentFmt) selectSlotFilter(r.value);
    });
  });

  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (currentPage > 1) loadHistoryPage(currentFmt, currentPage - 1, true).catch(() => {});
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      loadHistoryPage(currentFmt, currentPage + 1, true).catch(() => {});
    });
  }

  const checkHash = async () => {
    if (!location.hash) return;
    let id: string;
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    if (!id || id === 'live' || id === 'history') return;
    const fmtRadio = document.getElementById(`bf-${id}`) as HTMLInputElement | null;
    if (fmtRadio?.tagName === 'INPUT' && fmtRadio.name === 'bformat') {
      const alreadyActive =
        !currentLadderId &&
        fmtRadio.checked && currentFmt === fmtRadio.value && currentPage === 1;
      fmtRadio.checked = true;
      currentFmt = fmtRadio.value;
      currentLadderId = '';
      currentLadderTotal = undefined;
      document.getElementById('history')?.scrollIntoView();
      if (!alreadyActive) loadHistoryPage(currentFmt, 1, false).catch(() => {});
      return;
    }
    const el = document.getElementById(id);
    if (el?.tagName === 'TR') {
      el.classList.remove('hide');
      viewer.toggleBattleRow(el, true);
      el.scrollIntoView();
      return;
    }
    try {
      const res = await fetch(`${historyEndpoint}?id=${encodeURIComponent(id)}`, {
        cache: 'no-cache',
        headers: {Accept: 'application/json'},
      });
      if (!res.ok) return;
      const data = await res.json() as {match?: arena.BattleHistoryEntry};
      if (!data.match || !tbody) return;
      const existing = document.getElementById(data.match.id);
      if (existing?.tagName === 'TR') {
        viewer.toggleBattleRow(existing, true);
        existing.scrollIntoView();
        return;
      }
      const emptyRow = tbody.querySelector('.empty-row');
      if (emptyRow) emptyRow.remove();
      const pair = renderMatchPairElements(data.match, Math.floor(Date.now() / 1000), true);
      tbody.insertBefore(pair[1], tbody.firstChild);
      tbody.insertBefore(pair[0], pair[1]);
      pair[0].scrollIntoView();
    } catch {}
  };
  window.addEventListener('hashchange', () => { checkHash().catch(() => {}); });
  checkHash().catch(() => {});
  refreshTimestamps(Math.floor(Date.now() / 1000));

  let tickCount = 0;
  setInterval(() => {
    tickCount++;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const hbEl = document.getElementById('hb-age');
    if (hbEl) hbEl.textContent = `${Math.max(0, nowSeconds - state.updatedAt)}s`;
    const elEl = document.getElementById('live-elapsed');
    if (
      elEl && !replayLocked && state.live && !state.stale &&
      typeof state.live.startedAt === 'number' && state.live.startedAt > 0
    ) {
      elEl.textContent = fmt.formatElapsedSeconds(Math.max(0, nowSeconds - state.live.startedAt));
    }
    if (!replayLocked && state.live && !state.stale && state.live.activeSlot) {
      const seats = battles.liveDisplaySeats(state.live);
      const key = seats.activeSlot;
      const slot = key ? seats[key] : undefined;
      if (slot && key) {
        const dt = Math.max(0, nowSeconds - state.live.turnStartedAt);
        const turnEl = document.getElementById(`turn-${key}`);
        const bankEl = document.getElementById(`bank-${key}`);
        const timer = fmt.timerSettingsForFormat(state.live.format);
        const isVgcPreview = state.live.phase === 'preview' && timer.timeoutAutoChoose;
        if (turnEl) turnEl.textContent = `${dt}s`;
        if (bankEl && state.live.phase !== 'init' && !isVgcPreview) {
          bankEl.textContent = `${Math.max(0, Math.round(slot.bankSeconds - dt))}s`;
        }
      }
    }
    if (tickCount % 15 === 0) refreshTimestamps(nowSeconds);
  }, 1000);

  const syncRestartBanner = () => {
    const show = Boolean(state.restarting && !state.stale && !state.runningTournament?.id);
    const existing = document.getElementById('topbar');
    if (show) {
      if (!existing) {
        const hdr = document.querySelector('header');
        if (hdr) {
          const bar = document.createElement('div');
          bar.id = 'topbar';
          bar.className = 'restarting';
          bar.textContent = restartBannerText;
          hdr.insertBefore(bar, hdr.firstChild);
        }
      }
    } else if (existing?.classList.contains('restarting')) {
      existing.remove();
    }
  };

  const liveKey = (doc: arena.LiveDocument | undefined): string => {
    const tourId = doc?.runningTournament?.id || '';
    if (doc?.live && !doc.stale) {
      return `${doc.live.matchId}:${doc.live.heartbeatSeq}:${doc.stale}:${tourId}`;
    }
    const smokeKey = doc?.smokeTesting?.slug || doc?.smokeTesting?.name || '';
    return `idle:${Boolean(doc?.stale)}:${smokeKey}:${tourId}`;
  };

  let es: EventSource | undefined;
  let pollLive: (() => Promise<void>) | undefined;
  let catchUpNextSnapshot = false;
  let lastForegroundAt = 0;

  const applySnapshot = (next: arena.LiveDocument | undefined) => {
    if (!next) return;
    const shouldCatchUp = catchUpNextSnapshot;
    catchUpNextSnapshot = false;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const prevKey = liveKey(state);
    const nextKey = liveKey(next);
    state = next;
    syncRestartBanner();
    if (shouldCatchUp && needsReturnToLive()) {
      returnToLive(true);
    } else {
      if (prevKey !== nextKey) renderLive(nowSeconds);
      if (shouldCatchUp) catchUpAfterBackground();
    }
    if (Array.isArray(next.recentMatches) && next.recentMatches.length > 0) {
      for (let i = next.recentMatches.length - 1; i >= 0; i--) {
        prependMatchIfVisible(next.recentMatches[i], nowSeconds);
      }
    }
    refreshCurrentPagerCount();
    refreshTimestamps(nowSeconds);
  };

  if (typeof EventSource !== 'undefined') {
    es = new EventSource('/api/battles/stream');
    es.addEventListener('error', () => {
      if (document.hidden || Date.now() - lastForegroundAt < 10000) {
        catchUpNextSnapshot = true;
      }
    });
    fmt.onJsonEvent<arena.LiveDocument>(es, 'snapshot', applySnapshot);
    fmt.onJsonEvent<Partial<arena.LiveDocument>>(es, 'live', data => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      state.updatedAt = data.updatedAt || nowSeconds;
      state.stale = Boolean(data.stale);
      state.restarting = !state.stale && Boolean(data.restarting);
      state.smokeTesting = state.stale ? undefined : data.smokeTesting;
      state.live = state.stale ? undefined : data.live;
      state.runningTournament = data.runningTournament;
      syncRestartBanner();
      renderLive(nowSeconds);
    });
    fmt.onJsonEvent<Partial<arena.LiveDocument> & {match?: arena.BattleHistoryEntry}>(
      es,
      'match',
      data => {
        const nowSeconds = Math.floor(Date.now() / 1000);
        state.updatedAt = data.updatedAt || nowSeconds;
        state.stale = Boolean(data.stale);
        state.restarting = !state.stale && Boolean(data.restarting);
        state.smokeTesting = state.stale ? undefined : data.smokeTesting;
        state.live = state.stale ? undefined : data.live;
        state.runningTournament = data.runningTournament;
        if (data.totalMatches !== undefined) state.totalMatches = data.totalMatches;
        if (data.countsBySlot) state.countsBySlot = data.countsBySlot;
        syncRestartBanner();
        renderLive(nowSeconds);
        if (data.match) prependMatchIfVisible(data.match, nowSeconds);
        refreshCurrentPagerCount();
        refreshTimestamps(nowSeconds);
      }
    );
  } else {
    pollLive = async () => {
      try {
        const res = await fetch('/api/live.json', {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) return;
        applySnapshot(await res.json() as arena.LiveDocument);
      } catch {}
    };
    pollLive().catch(() => {});
    setInterval(() => { pollLive?.().catch(() => {}); }, 3000);
  }

  const onReturnFromBackground = () => {
    lastForegroundAt = Date.now();
    if (es && es.readyState !== EventSource.OPEN) {
      catchUpNextSnapshot = true;
    } else if (pollLive) {
      catchUpNextSnapshot = true;
      pollLive().catch(() => {});
    } else {
      catchUpAfterBackground();
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) onReturnFromBackground();
  });
  window.addEventListener('pageshow', ev => {
    if (ev.persisted) onReturnFromBackground();
  });
});
