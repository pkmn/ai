import * as ai from './ai-panel';
import {BattleGameHeader} from './battles';

export const SPEED_KEY = 'pkmn-viewer-speed';
export const VALID_SPEEDS: Record<string, 1> = {slow: 1, normal: 1, fast: 1, hyperfast: 1};

export interface ReplaySlotElement extends HTMLElement {
  _aiTelemetry?: ai.AiTurnSnapshot[];
  _aiSeat1?: string;
  _aiSeat2?: string;
  _aiSeat1Ver?: string;
  _aiSeat2Ver?: string;
  _p1Name?: string;
  _p2Name?: string;
  _viewerReady?: boolean;
  _pendingLines?: string[];
  _pendingP1Lines?: string[];
  _pendingP2Lines?: string[];
  _loadedLogUrl?: string;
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
    .then(res => (res.ok ? res.json() : null))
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
  slot: ReplaySlotElement | null | undefined,
  activeTurn?: number
): void {
  const panel = slot?.querySelector<HTMLElement>('.replay-ai-panel');
  if (!slot || !panel) return;
  const tele = Array.isArray(slot._aiTelemetry) ? slot._aiTelemetry : [];
  if (tele.length === 0) {
    panel.innerHTML = '';
    panel.classList.add('hide');
    return;
  }
  let snap = tele[0];
  const target = typeof activeTurn === 'number' ? activeTurn : tele[0].turn;
  for (const pt of tele) {
    if (pt.turn <= target) snap = pt;
  }
  const winHistory = ai.buildAiChartHistory(tele);
  const html = ai.renderAiPanelHtml(
    slot._aiSeat1 || slot._p1Name || 'P1',
    slot._aiSeat2 || slot._p2Name || 'P2',
    snap.p1,
    snap.p2,
    winHistory,
    {
      activeTurn: snap.turn,
      interactive: true,
      metric: panel.dataset.aiMetric as ai.AiChartMetric | undefined,
      p1Version: slot._aiSeat1Ver,
      p2Version: slot._aiSeat2Ver,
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
    const raw = ev.data;
    if (!raw || typeof raw !== 'object') return;
    const data = raw as Record<string, unknown>;
    const frames = document.querySelectorAll<HTMLIFrameElement>(frameSelector);
    let matchedFrame: HTMLIFrameElement | undefined;
    for (const f of Array.from(frames)) {
      if (ev.source === f.contentWindow) {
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
    if (data.type === 'playback' && typeof data.turn === 'number') {
      document.querySelectorAll<ReplaySlotElement>(slotSelector).forEach(slot => {
        const f = slot.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
        if (ev.source === f?.contentWindow) {
          renderReplayAiPanel(slot, data.turn as number);
        }
      });
      return;
    }
    if (data.type !== 'ready') return;
    document.querySelectorAll<ReplaySlotElement>(slotSelector).forEach(slot => {
      const f = slot.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
      if (!f) return;
      if (ev.source !== f.contentWindow) return;
      slot._viewerReady = true;
      syncFramePrefs(f);
      if (Array.isArray(slot._pendingLines) && slot._pendingLines.length > 0) {
        postToFrame(f, {
          type: 'load',
          lines: slot._pendingLines,
          p1Lines: slot._pendingP1Lines,
          p2Lines: slot._pendingP2Lines,
          live: false,
          side: 'p1',
        });
      }
    });
  });
}

export async function loadRowReplay(
  slot: ReplaySlotElement | null | undefined,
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

  if (slot._loadedLogUrl === logUrl && Array.isArray(slot._pendingLines)) {
    return;
  }
  slot._loadedLogUrl = logUrl;
  try {
    const fetchUrl = `${logUrl}${logUrl.includes('?') ? '&' : '?'}side=both`;
    const res = await fetch(fetchUrl);
    if (!res.ok) return;
    const ct = String(res.headers.get('content-type') || '');
    let lines: string[];
    let p1Lines: string[] | undefined;
    let p2Lines: string[] | undefined;
    if (ct.includes('application/json')) {
      const payload = await res.json() as {
        lines?: string[];
        p1Lines?: string[];
        p2Lines?: string[];
      };
      lines = Array.isArray(payload.lines) ? payload.lines : [];
      p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
      p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
    } else {
      const text = await res.text();
      lines = text.replace(/\n$/, '').split('\n');
    }
    if (slot._loadedLogUrl !== logUrl) return;
    slot._pendingLines = lines;
    slot._pendingP1Lines = p1Lines;
    slot._pendingP2Lines = p2Lines;
    slot._aiSeat1 = isSingleGame ? p1Name : seat1;
    slot._aiSeat2 = isSingleGame ? p2Name : seat2;
    slot._aiSeat1Ver = isSingleGame ? p1Ver : seat1Ver;
    slot._aiSeat2Ver = isSingleGame ? p2Ver : seat2Ver;
    slot._aiTelemetry = ai.extractAiTelemetryFromLines(lines);
    renderReplayAiPanel(slot, 0);
    const frame = slot.querySelector<HTMLIFrameElement>('iframe.replay-viewer-frame');
    if (slot._viewerReady && frame) {
      postToFrame(frame, {type: 'load', lines, p1Lines, p2Lines, live: false, side: 'p1'});
    }
  } catch {}
}

export function toggleBattleRow(row: Element, forceOpen?: boolean): void {
  const detail = row.nextElementSibling;
  if (!detail?.classList.contains('battle-detail-row')) return;
  const open = forceOpen !== undefined ? forceOpen : detail.classList.contains('hide');
  detail.classList.toggle('hide', !open);
  row.classList.toggle('expanded', open);
  row.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const slot = detail.querySelector<ReplaySlotElement>('.battle-detail[data-match-id]');
    if (slot && !slot._loadedLogUrl) {
      loadRowReplay(slot, 1).catch(() => {});
    }
  }
}

export function bindBattleTableInteractions(
  container: Element | null | undefined,
  opts?: {ignoreSelector?: string}
): void {
  if (!container) return;
  const ignoreSelector = opts?.ignoreSelector ?? 'a';
  container.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    if (!target) return;
    const replayLink = target.closest('a[data-replay-log]');
    if (replayLink) {
      const detailRow = replayLink.closest('tr.battle-detail-row');
      const slot = detailRow?.querySelector<ReplaySlotElement>('.battle-detail[data-match-id]');
      if (slot) {
        ev.preventDefault();
        const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
        loadRowReplay(slot, gNum).catch(() => {});
        return;
      }
    }
    if (target.closest(ignoreSelector)) return;
    const row = target.closest('tr.battle-row');
    if (row) toggleBattleRow(row);
  });
  container.addEventListener('keydown', ev => {
    const keyEv = ev as KeyboardEvent;
    if (keyEv.key !== 'Enter' && keyEv.key !== ' ') return;
    const target = keyEv.target as Element | null;
    const row = target?.closest('tr.battle-row');
    if (row && target === row) {
      keyEv.preventDefault();
      toggleBattleRow(row);
    }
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
    wrap: ReplaySlotElement,
    diagId: string,
    allIds: readonly string[],
    allLabels: readonly string[]
  ) => {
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
      const lines = Array.isArray(data.lines) ? data.lines : [];
      wrap._pendingLines = lines;
      wrap._pendingP1Lines = Array.isArray(data.p1Lines) ? data.p1Lines : undefined;
      wrap._pendingP2Lines = Array.isArray(data.p2Lines) ? data.p2Lines : undefined;
      wrap._p1Name = data.p1Name || 'P1';
      wrap._p2Name = data.p2Name || 'P2';
      wrap._aiTelemetry = ai.extractAiTelemetryFromLines(lines);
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
      wrap.innerHTML = '<div class="no">Failed to load diagnostic replay.</div>';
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
    const wrap = document.createElement('div') as ReplaySlotElement;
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

  document.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    const row = target?.closest?.(opts.rowSelector);
    if (!row) return;
    if (target?.closest?.('a, button, input, select, textarea')) return;
    toggleDiagRow(row);
  });
  document.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const target = ev.target as Element | null;
    if (target?.matches?.(opts.rowSelector)) {
      ev.preventDefault();
      toggleDiagRow(target);
    }
  });
}
