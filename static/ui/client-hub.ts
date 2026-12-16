import type * as arena from '../../server/arena';

import * as fmt from './format';

interface PkmnTimeApi {
  timestamp: (epochSeconds: number) => string;
  localize: (root?: ParentNode) => void;
}

fmt.bindAllClientTablePagers();

document.addEventListener('DOMContentLoaded', () => {
  const laddersSec = document.getElementById('ladders');
  const tournamentsSec = document.getElementById('tournaments');
  if (!laddersSec) return;

  const liveMatchIdBySlot = new Map<string, string>();
  const dismissedMatchBySlot = new Map<string, string>();

  const setSlotExpanded = (row: HTMLElement, open: boolean, auto: boolean) => {
    const slot = row.getAttribute('data-slot');
    if (!slot) return;
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && auto) row.dataset.autoExpanded = '1';
    else delete row.dataset.autoExpanded;
    laddersSec.querySelectorAll(`tr[data-season-for="${slot}"]`).forEach(sub => {
      sub.classList.toggle('hide', !open);
    });
  };

  const toggleSlot = (row: HTMLTableRowElement) => {
    const slot = row.getAttribute('data-slot');
    if (!slot) return;
    const wasAuto = row.dataset.autoExpanded === '1';
    const open = !row.classList.contains('expanded');
    setSlotExpanded(row, open, false);
    const liveId = liveMatchIdBySlot.get(slot);
    if (!open && (liveId || wasAuto)) dismissedMatchBySlot.set(slot, liveId ?? '*');
    else if (open) dismissedMatchBySlot.delete(slot);
  };

  fmt.bindExpandableRows(laddersSec, {
    rowSelector: 'tr.battle-row[data-slot]',
    ignoreSelector: 'a, button, input, select, label',
    onToggle: toggleSlot,
  });

  const getPkmnTime = (): PkmnTimeApi | undefined =>
    (window as unknown as {pkmnTime?: PkmnTimeApi}).pkmnTime;

  const makeLivePill = (href: string): HTMLAnchorElement => {
    const a = document.createElement('a');
    a.href = href;
    a.className = 'live-pill';
    a.textContent = '\u25cf LIVE';
    return a;
  };

  const applyLastCell = (
    td: HTMLElement,
    isLive: boolean,
    lastTs: number | undefined,
    nowSeconds: number
  ) => {
    if (lastTs !== undefined) td.setAttribute('data-last-ts', String(lastTs));
    if (isLive) {
      td.className = 'num';
      td.removeAttribute('data-ts');
      td.removeAttribute('title');
      td.removeAttribute('data-title-tmpl');
      td.removeAttribute('data-title-epochs');
      if (!td.querySelector('a.live-pill')) {
        td.replaceChildren(makeLivePill('/arena/battles/'));
      }
      return;
    }
    td.className = 'num muted';
    if (lastTs !== undefined && Number.isFinite(lastTs) && lastTs > 0) {
      td.setAttribute('data-ts', String(lastTs));
      td.setAttribute('data-title-tmpl', '{0}');
      td.setAttribute('data-title-epochs', String(lastTs));
      const pkmnTime = getPkmnTime();
      td.setAttribute(
        'title',
        pkmnTime ? pkmnTime.timestamp(lastTs) : fmt.formatUtcTimestamp(lastTs)
      );
      td.textContent = fmt.formatRelativeTime(nowSeconds, lastTs);
    } else {
      td.removeAttribute('data-ts');
      td.removeAttribute('title');
      td.removeAttribute('data-title-tmpl');
      td.removeAttribute('data-title-epochs');
      td.textContent = '\u2014';
    }
  };

  const syncTournaments = (running?: {id: string; name: string; href: string}) => {
    if (!tournamentsSec) return;
    const pkmnTime = getPkmnTime();
    tournamentsSec.querySelectorAll<HTMLTableRowElement>('tr[data-tournament-id]').forEach(tr => {
      const id = tr.dataset.tournamentId;
      const href = tr.dataset.tourHref || `/arena/tournaments/${encodeURIComponent(id ?? '')}/`;
      const td = tr.querySelector<HTMLElement>('td[data-tour-date]');
      if (!id || !td) return;
      const isRunning = running?.id === id;
      if (isRunning) {
        if (!td.querySelector('a.live-pill')) {
          td.replaceChildren(makeLivePill(href));
        }
      } else if (td.querySelector('a.live-pill')) {
        const startsAt = Number(td.dataset.startsAt);
        if (Number.isFinite(startsAt) && startsAt > 0) {
          const time = document.createElement('time');
          time.setAttribute('datetime', new Date(startsAt * 1000).toISOString());
          time.setAttribute('data-epoch', String(startsAt));
          time.setAttribute('data-fmt', 'date');
          time.setAttribute('data-title-tmpl', 'Starts {0}');
          time.setAttribute('data-title-epochs', String(startsAt));
          time.setAttribute('title', `Starts ${fmt.formatUtcTimestamp(startsAt)}`);
          time.textContent = fmt.formatUtcDate(startsAt);
          td.replaceChildren(time);
          pkmnTime?.localize(td);
        }
      }
    });
  };

  const applyStatus = (doc: arena.LiveStatusDocument) => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    fmt.syncTopbarBanner({
      stale: doc.stale,
      restarting: doc.restarting,
      runningTournament: doc.runningTournament,
    });

    const activeLive = !doc.stale ? doc.live : undefined;
    const livePastSlotMatch = new Map<string, string>();

    laddersSec.querySelectorAll<HTMLTableRowElement>('tr[data-ladder-id]').forEach(tr => {
      const ladderId = tr.dataset.ladderId;
      const status = tr.dataset.ladderStatus;
      if (!ladderId || !status) return;
      const stats = doc.ladders?.[ladderId];
      const matchesTd = tr.querySelector<HTMLElement>('td[data-hub-matches]');
      if (matchesTd && stats !== undefined) {
        matchesTd.textContent = stats.matches.toLocaleString('en-US');
      }
      const lastTd = tr.querySelector<HTMLElement>('td[data-hub-last]');
      const isLive = status !== 'upcoming' && status !== 'archived' &&
        activeLive?.ladderId === ladderId;
      if (lastTd) {
        const existingTs = Number(lastTd.getAttribute('data-last-ts'));
        const lastTs = stats?.lastAt ??
          (Number.isFinite(existingTs) && existingTs > 0 ? existingTs : undefined);
        applyLastCell(lastTd, isLive, lastTs, nowSeconds);
      }
      const parentSlot = tr.dataset.seasonFor;
      if (isLive && parentSlot && activeLive) {
        livePastSlotMatch.set(parentSlot, activeLive.matchId);
      }
    });

    laddersSec.querySelectorAll<HTMLTableRowElement>('tr.battle-row[data-slot]').forEach(row => {
      const slot = row.getAttribute('data-slot');
      if (!slot) return;
      const matchId = livePastSlotMatch.get(slot);
      if (matchId) {
        liveMatchIdBySlot.set(slot, matchId);
        if (dismissedMatchBySlot.get(slot) === '*') dismissedMatchBySlot.set(slot, matchId);
        if (!row.classList.contains('expanded') && dismissedMatchBySlot.get(slot) !== matchId) {
          setSlotExpanded(row, true, true);
        }
      } else {
        liveMatchIdBySlot.delete(slot);
        dismissedMatchBySlot.delete(slot);
        if (row.classList.contains('expanded') && row.dataset.autoExpanded === '1') {
          setSlotExpanded(row, false, false);
        }
      }
    });

    syncTournaments(doc.runningTournament);
  };

  fmt.connectVisibilitySse('/api/battles/stream?summary=1', es => {
    fmt.onJsonEvent<arena.LiveStatusDocument>(es, 'status', applyStatus);
  });

  setInterval(() => {
    fmt.refreshRelativeTimestamps(laddersSec);
  }, 30_000);
});
