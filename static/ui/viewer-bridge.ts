import type * as arena from '../../server/arena';

import * as ai from './ai-panel';
import {BattleGameHeader} from './battles';
import * as client from './client';

export const SPEED_KEY = 'pkmn-viewer-speed';
export const VALID_SPEEDS: Record<string, 1> = {slow: 1, normal: 1, fast: 1, hyperfast: 1};

interface ReplaySeatMeta {
  name: string;
  version?: string;
}

interface ReplaySlotState {
  aiTelemetry?: ai.AiTurnSnapshot[];
  winHistory?: arena.WinHistoryPoint[];
  lastRenderedAiTurn?: number;
  aiSeats?: {p1: ReplaySeatMeta; p2: ReplaySeatMeta};
  names?: {p1: string; p2: string};
  viewerReady?: boolean;
  pending?: {
    lines: string[];
    p1Lines?: string[];
    p2Lines?: string[];
    p1Pokemon?: unknown[];
    p2Pokemon?: unknown[];
  };
  loadedLogUrl?: string;
}

const SLOT_STATES = new WeakMap<HTMLElement, ReplaySlotState>();

function getSlotState(slot: HTMLElement): ReplaySlotState {
  let state = SLOT_STATES.get(slot);
  if (!state) {
    state = {};
    SLOT_STATES.set(slot, state);
  }
  return state;
}

export function postToFrame(frameEl: HTMLIFrameElement | null | undefined, msg: unknown): void {
  if (frameEl?.contentWindow) {
    frameEl.contentWindow.postMessage(msg, '*');
  }
}

export function syncFramePrefs(frameEl: HTMLIFrameElement | null | undefined): void {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  postToFrame(frameEl, {type: 'theme', dark});
  try {
    const saved = localStorage.getItem(SPEED_KEY);
    if (saved && Object.prototype.hasOwnProperty.call(VALID_SPEEDS, saved)) {
      postToFrame(frameEl, {type: 'speed', speed: saved});
    }
  } catch {}
}

function handleRandbatsRequest(
  matchedFrame: HTMLIFrameElement,
  data: Record<string, unknown>
): boolean {
  if (
    data.type !== 'randbats' ||
    typeof data.format !== 'string' ||
    !/^[a-z0-9]+$/.test(data.format)
  ) {
    return false;
  }
  const format = data.format;
  fetch(`/arena/viewer/randbats/${format}.json`)
    .then(res => (res.ok ? res.json() : undefined))
    .then(payload => {
      if (payload) {
        postToFrame(matchedFrame, {type: 'randbats', format, data: payload});
      } else {
        postToFrame(matchedFrame, {type: 'randbats-error', format});
      }
    })
    .catch(() => {
      postToFrame(matchedFrame, {type: 'randbats-error', format});
    });
  return true;
}

export function renderReplayAiPanel(
  slot: HTMLElement | null | undefined,
  activeTurn?: number
): void {
  const panel = slot?.querySelector<HTMLElement>('.replay-ai-panel');
  if (!slot || !panel) return;
  const state = SLOT_STATES.get(slot);
  const tele = state?.aiTelemetry ?? [];
  if (tele.length === 0) {
    if (state) state.lastRenderedAiTurn = undefined;
    panel.innerHTML = '';
    panel.classList.add('hide');
    return;
  }
  let snap = tele[0];
  const target = typeof activeTurn === 'number' ? activeTurn : tele[0].turn;
  for (const pt of tele) {
    if (pt.turn <= target) snap = pt;
  }
  if (state?.lastRenderedAiTurn === snap.turn) return;
  const winHistory = state?.winHistory ?? ai.buildAiChartHistory(tele);
  if (state) {
    state.winHistory = winHistory;
    state.lastRenderedAiTurn = snap.turn;
  }
  const html = ai.renderAiPanelHtml(
    state?.aiSeats?.p1.name || state?.names?.p1 || 'P1',
    state?.aiSeats?.p2.name || state?.names?.p2 || 'P2',
    snap.p1,
    snap.p2,
    winHistory,
    {
      activeTurn: snap.turn,
      interactive: true,
      metric: panel.dataset.aiMetric as ai.AiChartMetric | undefined,
      p1Version: state?.aiSeats?.p1.version,
      p2Version: state?.aiSeats?.p2.version,
    }
  );
  panel.innerHTML = html;
  panel.classList.toggle('hide', !html);
}

export interface ViewerBridgeOptions {
  frameSelector?: string;
  slotSelector?: string;
  onFrameMessage?: (
    matchedFrame: HTMLIFrameElement,
    data: Record<string, unknown>,
    ev: MessageEvent
  ) => boolean | void;
}

export function installViewerMessageBridge(opts: ViewerBridgeOptions = {}): void {
  ai.installAiChartInteraction();
  const frameSelector = opts.frameSelector ?? 'iframe.viewer-frame';
  const slotSelector = opts.slotSelector ?? '.battle-detail[data-match-id]';

  window.addEventListener('message', ev => {
    if (!ev.source || ev.origin !== 'null') return;
    const raw = ev.data;
    if (!raw || typeof raw !== 'object') return;
    const data = raw as Record<string, unknown>;
    const frames = document.querySelectorAll<HTMLIFrameElement>(frameSelector);
    let matchedFrame: HTMLIFrameElement | undefined;
    for (const f of Array.from(frames)) {
      if (f.contentWindow && ev.source === f.contentWindow) {
        matchedFrame = f;
        break;
      }
    }
    if (!matchedFrame) return;
    if (handleRandbatsRequest(matchedFrame, data)) return;
    if (
      data.type === 'speed' &&
      typeof data.speed === 'string' &&
      Object.prototype.hasOwnProperty.call(VALID_SPEEDS, data.speed)
    ) {
      try {
        localStorage.setItem(SPEED_KEY, data.speed);
      } catch {}
      return;
    }
    if (opts.onFrameMessage?.(matchedFrame, data, ev) === true) return;
    if (!matchedFrame.classList.contains('replay-viewer-frame')) return;
    const slot = matchedFrame.closest<HTMLElement>(slotSelector);
    if (!slot) return;
    if (data.type === 'playback' && typeof data.turn === 'number') {
      renderReplayAiPanel(slot, data.turn);
      return;
    }
    if (data.type !== 'ready') return;
    const state = getSlotState(slot);
    state.viewerReady = true;
    syncFramePrefs(matchedFrame);
    if (state.pending && state.pending.lines.length > 0) {
      postToFrame(matchedFrame, {
        type: 'load',
        lines: state.pending.lines,
        p1Lines: state.pending.p1Lines,
        p2Lines: state.pending.p2Lines,
        p1Pokemon: state.pending.p1Pokemon,
        p2Pokemon: state.pending.p2Pokemon,
        live: false,
        side: 'p1',
      });
    }
  });

  // Deferred page scripts can attach after an SSR-mounted iframe already booted and posted `ready`.
  const mountedFrames = document.querySelectorAll<HTMLIFrameElement>(frameSelector);
  for (const frame of Array.from(mountedFrames)) {
    if (frame.getAttribute('src') && frame.contentWindow) {
      postToFrame(frame, {type: 'ping'});
    }
  }
}

export async function loadRowReplay(
  slot: HTMLElement | null | undefined,
  gameNum: number
): Promise<void> {
  if (!slot) return;
  const matchId = slot.getAttribute('data-match-id') || '';
  const p1Name = slot.getAttribute('data-p1-name') || 'P1';
  const p2Name = slot.getAttribute('data-p2-name') || 'P2';
  const p1Ver = slot.getAttribute('data-p1-version') || '';
  const p2Ver = slot.getAttribute('data-p2-version') || '';
  const isSingleGame = slot.getAttribute('data-single-game') === '1';
  const sameSeats = slot.getAttribute('data-same-seats') === '1';
  const totalGames = Math.max(1, Number(slot.getAttribute('data-total-games')) || 2);
  const logUrls: string[] = [];
  for (let i = 1; i <= totalGames; i++) {
    logUrls.push(slot.getAttribute(`data-g${i}-log`) || '');
  }
  const reqGame = Number(gameNum) || 1;
  const activeGame = (reqGame >= 1 && reqGame <= totalGames && logUrls[reqGame - 1])
    ? reqGame
    : Math.max(1, logUrls.findIndex(Boolean) + 1);
  const logUrl = logUrls[activeGame - 1] || '';
  if (!logUrl) return;

  let wrap = slot.querySelector<HTMLElement>('.battle-replay-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'battle-replay-wrap';
    wrap.innerHTML =
      '<div class="series-bar">' +
        '<span class="replay-bar-left"></span>' +
        '<span class="replay-bar-right"></span>' +
      '</div>' +
      '<div class="ai-panel replay-ai-panel hide"></div>' +
      '<div class="viewer-wrap">' +
        '<iframe class="viewer-frame replay-viewer-frame" src="/arena/viewer/" ' +
          'title="Pokémon Showdown replay viewer" ' +
          'sandbox="allow-scripts"></iframe>' +
      '</div>';
    wrap.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      const hit = target?.closest?.('[data-seek-turn]');
      if (!hit) return;
      const turn = Number(hit.getAttribute('data-seek-turn'));
      if (!Number.isFinite(turn)) return;
      const f = slot.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
      if (f) postToFrame(f, {type: 'seek', turn});
      renderReplayAiPanel(slot, turn);
    });
    slot.appendChild(wrap);
  }
  const leftEl = slot.querySelector('.replay-bar-left');
  const rightEl = slot.querySelector('.replay-bar-right');
  const swappedSeats = !sameSeats && activeGame === 2;
  const seat1 = swappedSeats ? p2Name : p1Name;
  const seat2 = swappedSeats ? p1Name : p2Name;
  const seat1Ver = swappedSeats ? p2Ver : p1Ver;
  const seat2Ver = swappedSeats ? p1Ver : p2Ver;
  if (leftEl) {
    leftEl.innerHTML = String(
      BattleGameHeader({
        prefix: h('strong', undefined, 'Replay'),
        matchId,
        game: isSingleGame ? undefined : activeGame,
        totalGames: isSingleGame ? undefined : totalGames,
        seats: isSingleGame
          ? {
            p1: {name: p1Name, version: p1Ver || undefined},
            p2: {name: p2Name, version: p2Ver || undefined},
          }
          : {
            p1: {name: seat1, version: seat1Ver || undefined},
            p2: {name: seat2, version: seat2Ver || undefined},
          },
      })
    );
  }
  if (rightEl) {
    const pills: string[] = [];
    if (!isSingleGame) {
      for (let i = 0; i < totalGames; i++) {
        const u = logUrls[i];
        if (!u) continue;
        const gIdx = i + 1;
        pills.push(String(
          h(
            'a',
            {
              href: u,
              'data-replay-log': u,
              'data-replay-match': matchId,
              'data-replay-game': gIdx,
            },
            h(
              'svg',
              {className: 'inline-icon', viewBox: '0 0 24 24', 'aria-hidden': 'true'},
              h('path', {d: 'M7 5l12 7-12 7z'})
            ),
            `Game ${gIdx}`
          )
        ));
      }
    }
    rightEl.innerHTML = pills.join(' · ');
  }

  const state = getSlotState(slot);
  if (state.loadedLogUrl === logUrl && state.pending) {
    return;
  }
  state.loadedLogUrl = logUrl;
  try {
    const fetchUrl = `${logUrl}${logUrl.includes('?') ? '&' : '?'}side=both`;
    const res = await fetch(fetchUrl);
    if (!res.ok) {
      if (state.loadedLogUrl === logUrl) state.loadedLogUrl = undefined;
      return;
    }
    const ct = String(res.headers.get('content-type') || '');
    let lines: string[];
    let p1Lines: string[] | undefined;
    let p2Lines: string[] | undefined;
    let p1Pokemon: unknown[] | undefined;
    let p2Pokemon: unknown[] | undefined;
    if (ct.includes('application/json')) {
      const payload = await res.json() as {
        lines?: string[];
        p1Lines?: string[];
        p2Lines?: string[];
        p1Pokemon?: unknown[];
        p2Pokemon?: unknown[];
      };
      lines = Array.isArray(payload.lines) ? payload.lines : [];
      p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
      p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
      p1Pokemon = Array.isArray(payload.p1Pokemon) ? payload.p1Pokemon : undefined;
      p2Pokemon = Array.isArray(payload.p2Pokemon) ? payload.p2Pokemon : undefined;
    } else {
      const text = await res.text();
      lines = text.replace(/\n$/, '').split('\n');
    }
    if (state.loadedLogUrl !== logUrl) return;
    state.pending = {lines, p1Lines, p2Lines, p1Pokemon, p2Pokemon};
    state.aiSeats = {
      p1: {name: isSingleGame ? p1Name : seat1, version: isSingleGame ? p1Ver : seat1Ver},
      p2: {name: isSingleGame ? p2Name : seat2, version: isSingleGame ? p2Ver : seat2Ver},
    };
    state.aiTelemetry = ai.extractAiTelemetryFromLines(lines);
    state.winHistory = ai.buildAiChartHistory(state.aiTelemetry);
    state.lastRenderedAiTurn = undefined;
    renderReplayAiPanel(slot, 0);
    const frame = slot.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
    if (state.viewerReady && frame) {
      postToFrame(frame, {
        type: 'load',
        lines,
        p1Lines,
        p2Lines,
        p1Pokemon,
        p2Pokemon,
        live: false,
        side: 'p1',
      });
    }
  } catch {
    if (state.loadedLogUrl === logUrl) state.loadedLogUrl = undefined;
  }
}

export function toggleBattleRow(row: Element, forceOpen?: boolean): void {
  const detail = row.nextElementSibling;
  if (!detail?.classList.contains('battle-detail-row')) return;
  const open = forceOpen !== undefined ? forceOpen : detail.classList.contains('hide');
  detail.classList.toggle('hide', !open);
  row.classList.toggle('expanded', open);
  row.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const slot = detail.querySelector<HTMLElement>('.battle-detail[data-match-id]');
    if (slot && !SLOT_STATES.get(slot)?.loadedLogUrl) {
      loadRowReplay(slot, 1).catch(() => {});
    }
  }
}

export function bindBattleTableInteractions(
  container: Element | null | undefined,
  opts?: {ignoreSelector?: string}
): void {
  if (!container) return;
  container.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    const replayLink = target?.closest('a[data-replay-log]');
    if (!replayLink) return;
    const detailRow = replayLink.closest('tr.battle-detail-row');
    const slot = detailRow?.querySelector<HTMLElement>('.battle-detail[data-match-id]');
    if (!slot) return;
    ev.preventDefault();
    const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
    loadRowReplay(slot, gNum).catch(() => {});
  });
  client.bindExpandableRows(container, {
    rowSelector: 'tr.battle-row',
    ignoreSelector: opts?.ignoreSelector ?? 'a',
    requireExactKeyTarget: true,
    onToggle: toggleBattleRow,
  });
}

export interface DiagnosticReplayOptions {
  apiPrefix: string;
  rowSelector: string;
  frameSelector?: string;
  onLiveFrameMessage?: (
    matchedFrame: HTMLIFrameElement,
    data: Record<string, unknown>,
    ev: MessageEvent
  ) => boolean | void;
}

export function mountDiagnosticReplayController(opts: DiagnosticReplayOptions): void {
  installViewerMessageBridge({
    frameSelector: opts.frameSelector ?? 'iframe.replay-viewer-frame',
    slotSelector: '.diag-replay-wrap',
    onFrameMessage: opts.onLiveFrameMessage,
  });

  const loadDiagReplayInto = async (
    wrap: HTMLElement,
    diagId: string,
    allIds: readonly string[],
    allLabels: readonly string[]
  ) => {
    const state = getSlotState(wrap);
    state.loadedLogUrl = diagId;
    wrap.innerHTML = '<div class="muted">Loading diagnostic replay…</div>';
    try {
      const res = await fetch(`${opts.apiPrefix}/${diagId}/log`, {
        headers: {Accept: 'application/json'},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as {
        lines?: string[];
        p1Lines?: string[];
        p2Lines?: string[];
        p1Name?: string;
        p2Name?: string;
      };
      if (state.loadedLogUrl !== diagId) return;
      const lines = Array.isArray(data.lines) ? data.lines : [];
      state.pending = {
        lines,
        p1Lines: Array.isArray(data.p1Lines) ? data.p1Lines : undefined,
        p2Lines: Array.isArray(data.p2Lines) ? data.p2Lines : undefined,
      };
      state.names = {p1: data.p1Name || 'P1', p2: data.p2Name || 'P2'};
      state.aiTelemetry = ai.extractAiTelemetryFromLines(lines);
      state.winHistory = ai.buildAiChartHistory(state.aiTelemetry);
      state.lastRenderedAiTurn = undefined;
      const tabsHtml = allIds.length > 1
        ? String(
          h(
            'div',
            {className: 'diag-tabs'},
            allIds.map((id, i) => [
              i > 0 && h('span', {className: 'muted'}, '·'),
              h(
                'button',
                {
                  type: 'button',
                  className: `link-btn diag-tab-btn${id === diagId ? ' active' : ''}`,
                  'data-diag-id': id,
                },
                allLabels[i] || `Game ${i + 1}`
              ),
            ])
          )
        )
        : '';
      wrap.innerHTML =
        tabsHtml +
        '<div class="ai-panel replay-ai-panel hide"></div>' +
        '<div class="viewer-wrap">' +
          '<iframe class="viewer-frame replay-viewer-frame" src="/arena/viewer/" ' +
            'title="Diagnostic replay viewer" sandbox="allow-scripts"></iframe>' +
        '</div>';
      wrap.querySelectorAll('.diag-tab-btn').forEach(tabBtn => {
        tabBtn.addEventListener('click', () => {
          const nextId = tabBtn.getAttribute('data-diag-id');
          if (nextId && nextId !== diagId) {
            loadDiagReplayInto(wrap, nextId, allIds, allLabels).catch(() => {});
          }
        });
      });
      renderReplayAiPanel(wrap, 0);
    } catch {
      if (state.loadedLogUrl === diagId) {
        state.loadedLogUrl = undefined;
        wrap.innerHTML = '<div class="no">Failed to load diagnostic replay.</div>';
      }
    }
  };

  const toggleDiagRow = (row: Element) => {
    const rawIds = row.getAttribute('data-diag-ids') || '';
    const allIds = rawIds.split(',').filter(Boolean);
    if (!allIds.length || !row.parentNode) return;
    const allLabels = (row.getAttribute('data-diag-labels') || '').split('|');
    const existing = row.nextElementSibling;
    if (existing?.classList.contains('diag-replay-row')) {
      existing.remove();
      row.classList.remove('expanded');
      row.setAttribute('aria-expanded', 'false');
      return;
    }
    row.classList.add('expanded');
    row.setAttribute('aria-expanded', 'true');
    const detailRow = document.createElement('tr');
    detailRow.className = 'diag-replay-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    const wrap = document.createElement('div');
    wrap.className = 'diag-replay-wrap';
    wrap.addEventListener('click', wev => {
      const target = wev.target as Element | null;
      const hit = target?.closest?.('[data-seek-turn]');
      if (!hit) return;
      const turn = Number(hit.getAttribute('data-seek-turn'));
      if (!Number.isFinite(turn)) return;
      const f = wrap.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
      if (f) postToFrame(f, {type: 'seek', turn});
      renderReplayAiPanel(wrap, turn);
    });
    td.appendChild(wrap);
    detailRow.appendChild(td);
    row.parentNode.insertBefore(detailRow, row.nextSibling);
    loadDiagReplayInto(wrap, allIds[0], allIds, allLabels).catch(() => {});
  };

  client.bindExpandableRows(document, {
    rowSelector: opts.rowSelector,
    ignoreSelector: 'a, button, input, select, textarea',
    requireExactKeyTarget: true,
    onToggle: toggleDiagRow,
  });
}

export interface LiveViewerPayload {
  lines: string[];
  p1Lines?: string[];
  p2Lines?: string[];
  p1Pokemon?: unknown[];
  p2Pokemon?: unknown[];
  seekEnd?: boolean;
  ended?: boolean;
}

export interface LiveViewerController {
  isReady(): boolean;
  onReady(): void;
  load(payload: LiveViewerPayload, key?: string): void;
  append(payload: LiveViewerPayload): void;
  sync(payload: LiveViewerPayload, key?: string): void;
  end(): void;
  clear(): void;
  seekEnd(): void;
}

export function createLiveViewerController(
  frame: HTMLIFrameElement | null,
  wrap?: HTMLElement | null
): LiveViewerController {
  let ready = false;
  let currentKey = '';
  let sentLines = 0;
  let sentP1 = 0;
  let sentP2 = 0;
  let sentEnd = false;
  let pending: LiveViewerPayload | undefined;

  const ensureSrc = () => {
    if (frame && !frame.getAttribute('src')) {
      frame.setAttribute('src', '/arena/viewer/');
    }
  };

  const sendLoad = (payload: LiveViewerPayload) => {
    const lines = Array.isArray(payload.lines) ? payload.lines : [];
    const p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
    const p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
    sentLines = lines.length;
    sentP1 = p1Lines ? p1Lines.length : 0;
    sentP2 = p2Lines ? p2Lines.length : 0;
    sentEnd = false;
    if (!ready) return;
    postToFrame(frame, {
      type: 'load',
      lines,
      p1Lines,
      p2Lines,
      p1Pokemon: payload.p1Pokemon,
      p2Pokemon: payload.p2Pokemon,
      live: true,
      ...(payload.seekEnd !== undefined ? {seekEnd: payload.seekEnd} : {}),
      side: 'p1',
    });
    if (payload.ended) {
      postToFrame(frame, {type: 'end'});
      sentEnd = true;
    }
  };

  const sendAppend = (payload: LiveViewerPayload) => {
    const lines = Array.isArray(payload.lines) ? payload.lines : [];
    const p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
    const p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
    if (ready && lines.length > sentLines) {
      postToFrame(frame, {
        type: 'append',
        lines: lines.slice(sentLines),
        p1Lines: p1Lines ? p1Lines.slice(sentP1) : undefined,
        p2Lines: p2Lines ? p2Lines.slice(sentP2) : undefined,
        p1Pokemon: payload.p1Pokemon,
        p2Pokemon: payload.p2Pokemon,
      });
    }
    sentLines = lines.length;
    sentP1 = p1Lines ? p1Lines.length : 0;
    sentP2 = p2Lines ? p2Lines.length : 0;
    if (payload.ended && ready && !sentEnd) {
      postToFrame(frame, {type: 'end'});
      sentEnd = true;
    }
  };

  return {
    isReady: () => ready,
    onReady() {
      ready = true;
      sentLines = 0;
      sentP1 = 0;
      sentP2 = 0;
      sentEnd = false;
      syncFramePrefs(frame);
      if (pending && pending.lines.length > 0) sendLoad(pending);
    },
    load(payload, key) {
      if (key !== undefined) currentKey = key;
      pending = payload;
      wrap?.classList.remove('hide');
      ensureSrc();
      sendLoad(payload);
    },
    append(payload) {
      pending = payload;
      wrap?.classList.remove('hide');
      ensureSrc();
      sendAppend(payload);
    },
    sync(payload, key) {
      const lines = Array.isArray(payload.lines) ? payload.lines : [];
      if (!frame || lines.length === 0) return;
      const p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
      const p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
      const keyChanged = key !== undefined && key !== currentKey;
      if (keyChanged) {
        currentKey = key;
        sentLines = 0;
        sentP1 = 0;
        sentP2 = 0;
        sentEnd = false;
      }
      pending = payload;
      wrap?.classList.remove('hide');
      ensureSrc();
      if (!ready) return;
      const resetNeeded =
        sentLines === 0 ||
        lines.length < sentLines ||
        (p1Lines !== undefined && p1Lines.length < sentP1) ||
        (p2Lines !== undefined && p2Lines.length < sentP2);
      if (resetNeeded) sendLoad(payload);
      else sendAppend(payload);
    },
    end() {
      if (pending) pending = {...pending, ended: true};
      if (ready && !sentEnd) {
        postToFrame(frame, {type: 'end'});
        sentEnd = true;
      }
    },
    clear() {
      const had = sentLines > 0 || Boolean(pending);
      pending = undefined;
      currentKey = '';
      sentLines = 0;
      sentP1 = 0;
      sentP2 = 0;
      sentEnd = false;
      wrap?.classList.add('hide');
      if (ready && had) postToFrame(frame, {type: 'load', lines: []});
    },
    seekEnd() {
      postToFrame(frame, {type: 'seekEnd'});
    },
  };
}
