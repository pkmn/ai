import * as fmt from './format';

export class HttpError<T = Record<string, unknown>> extends Error {
  readonly status: number;
  readonly data: T;

  constructor(message: string, status: number, data: T) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.data = data;
  }
}

export function errorMessage(err: unknown, fallback = 'Request failed.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function onReady(fn: () => void): void {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fn, {once: true});
  } else {
    fn();
  }
}

export function readJsonScript<T>(id: string): T | undefined {
  const el = document.getElementById(id);
  if (!el) return undefined;
  try {
    return JSON.parse(el.textContent || '{}') as T;
  } catch {
    return undefined;
  }
}

export function updateTablePager(
  pager: HTMLElement | null | undefined,
  page: number,
  total: number,
  overridePageSize?: number
): {page: number; totalPages: number} {
  if (!pager) return {page: 1, totalPages: 1};
  const pageSize = Number(overridePageSize || pager.dataset.pageSize) || fmt.TABLE_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const clamped = Math.min(Math.max(1, page), totalPages);
  const prevBtn = pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
  const nextBtn = pager.querySelector<HTMLButtonElement>('[data-pager-next]');
  const infoEl = pager.querySelector('[data-pager-info]');
  const singular = pager.dataset.singular || 'row';
  const plural = pager.dataset.plural || 'rows';
  pager.classList.toggle('hide', totalPages <= 1);
  if (prevBtn) prevBtn.disabled = clamped <= 1;
  if (nextBtn) nextBtn.disabled = clamped >= totalPages;
  if (infoEl) {
    const word = total === 1 ? singular : plural;
    infoEl.textContent =
      `Page ${clamped} of ${totalPages} (${total.toLocaleString('en-US')} ${word})`;
  }
  return {page: clamped, totalPages};
}

export function bindClientTablePager(
  pager: HTMLElement,
  opts?: {
    pageSize?: number;
    getTbody?: () => HTMLElement | null | undefined;
    rowFilter?: (row: HTMLTableRowElement) => boolean;
  }
): {apply: (resetPage?: boolean) => void} | undefined {
  const getTbody = opts?.getTbody ?? (() => pager.previousElementSibling?.querySelector('tbody'));
  if (!getTbody()) return undefined;
  const pageSize = opts?.pageSize ?? (Number(pager.dataset.pageSize) || fmt.TABLE_PAGE_SIZE);
  const prevBtn = pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
  const nextBtn = pager.querySelector<HTMLButtonElement>('[data-pager-next]');
  let page = 1;
  const apply = (resetPage = false) => {
    if (resetPage) page = 1;
    const tbody = getTbody();
    if (!tbody) return;
    const allRows = Array.from(tbody.querySelectorAll('tr')).filter(
      r => !r.classList.contains('diag-replay-row') && !r.classList.contains('battle-detail-row')
    );
    const matchingRows = opts?.rowFilter ? allRows.filter(opts.rowFilter) : allRows;
    const matchedSet = opts?.rowFilter ? new Set(matchingRows) : undefined;
    const state = updateTablePager(pager, page, matchingRows.length, pageSize);
    page = state.page;
    const start = (page - 1) * pageSize;
    let visibleIdx = 0;
    allRows.forEach(row => {
      let hidden: boolean;
      if (matchedSet && !matchedSet.has(row)) {
        hidden = true;
      } else {
        hidden = visibleIdx < start || visibleIdx >= start + pageSize;
        visibleIdx++;
      }
      row.classList.toggle('hide', hidden);
      if (hidden) {
        const next = row.nextElementSibling;
        if (next?.classList.contains('diag-replay-row')) {
          next.remove();
          row.classList.remove('expanded');
          row.setAttribute('aria-expanded', 'false');
        } else if (next?.classList.contains('battle-detail-row')) {
          next.classList.add('hide');
          row.classList.remove('expanded');
          row.setAttribute('aria-expanded', 'false');
        }
      }
    });
  };
  if (!pager.dataset.pagerBound) {
    pager.dataset.pagerBound = '1';
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (page > 1) {
          page--;
          apply();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        page++;
        apply();
      });
    }
  }
  return {apply};
}

export function bindAllClientTablePagers(rootEl: ParentNode = document): void {
  rootEl
    .querySelectorAll<HTMLElement>(
      '.pager[data-table-pager]:not([data-server-pager]):not([data-manual-pager])'
    )
    .forEach(pager => {
      bindClientTablePager(pager);
    });
}

export interface ServerPagerHandle {
  getPage: () => number;
  loadPage: (targetPage: number, opts?: {scroll?: boolean}) => Promise<void>;
}

export function wireServerPager<T extends {page: number; total: number; pageSize?: number}>(opts: {
  pager: HTMLElement | null | undefined;
  initialPage?: number;
  pageSize?: number;
  scrollTarget?: Element | null;
  fetchPage: (page: number, limit: number) => Promise<T>;
  onData: (data: T) => void;
  onError?: (err: unknown) => void;
}): ServerPagerHandle {
  let page = opts.initialPage ?? 1;
  let seq = 0;
  const pageSize =
    opts.pageSize ?? (Number(opts.pager?.dataset.pageSize) || fmt.TABLE_PAGE_SIZE);

  const loadPage = async (targetPage: number, loadOpts?: {scroll?: boolean}) => {
    const mySeq = ++seq;
    const prevBtn = opts.pager?.querySelector<HTMLButtonElement>('[data-pager-prev]');
    const nextBtn = opts.pager?.querySelector<HTMLButtonElement>('[data-pager-next]');
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    try {
      const data = await opts.fetchPage(targetPage, pageSize);
      if (mySeq !== seq) return;
      page = data.page;
      opts.onData(data);
      updateTablePager(opts.pager, data.page, data.total, data.pageSize ?? pageSize);
      if (loadOpts?.scroll && opts.scrollTarget) {
        opts.scrollTarget.scrollIntoView({behavior: 'smooth', block: 'start'});
      }
    } catch (err) {
      if (mySeq !== seq) return;
      opts.onError?.(err);
    }
  };

  if (opts.pager && !opts.pager.dataset.pagerBound) {
    opts.pager.dataset.pagerBound = '1';
    const prevBtn = opts.pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
    const nextBtn = opts.pager.querySelector<HTMLButtonElement>('[data-pager-next]');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (page > 1) loadPage(page - 1, {scroll: true}).catch(() => {});
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        loadPage(page + 1, {scroll: true}).catch(() => {});
      });
    }
  }

  return {
    getPage: () => page,
    loadPage,
  };
}

export function escapeAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export async function copyToClipboard(
  text: string,
  fallbackInput?: HTMLInputElement | HTMLTextAreaElement | null
): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  if (fallbackInput) {
    try {
      fallbackInput.select();
      return document.execCommand('copy');
    } catch {}
  }
  return false;
}

const copyFlashTimers = new WeakMap<Element, number>();

export async function flashCopyButton(
  btn: HTMLElement,
  text: string,
  opts?: {
    copiedLabel?: string;
    durationMillis?: number;
    fallbackInput?: HTMLInputElement | HTMLTextAreaElement | null;
  }
): Promise<boolean> {
  const ok = await copyToClipboard(text, opts?.fallbackInput);
  if (!ok) return false;
  const orig = btn.dataset.origLabel ?? btn.textContent ?? 'Copy';
  if (!btn.dataset.origLabel) btn.dataset.origLabel = orig;
  const prevTimer = copyFlashTimers.get(btn);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);
  btn.textContent = opts?.copiedLabel ?? 'Copied';
  const timer = window.setTimeout(() => {
    btn.textContent = orig;
    copyFlashTimers.delete(btn);
  }, opts?.durationMillis ?? 1500);
  copyFlashTimers.set(btn, timer);
  return true;
}

export function bindSortableTable(
  table: HTMLTableElement,
  opts?: {
    onSorted?: () => void;
    rowFilter?: (tr: HTMLTableRowElement) => boolean;
    includeDetailSibling?: boolean;
  }
): void {
  let sortCol = -1;
  let sortAsc = false;
  table.querySelectorAll<HTMLTableCellElement>('th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const col = Number(th.dataset.col);
      const isNum = th.dataset.type === 'num';
      const defaultAsc = !isNum || th.dataset.asc === '1';
      sortAsc = sortCol === col ? !sortAsc : defaultAsc;
      sortCol = col;
      const tbody = table.querySelector('tbody');
      if (!tbody) return;
      const allRows = Array.from(tbody.children).filter(
        (el): el is HTMLTableRowElement => el.tagName === 'TR'
      );
      const primaryRows = allRows.filter(tr => {
        if (
          tr.classList.contains('battle-detail-row') ||
          tr.classList.contains('stats-empty-row')
        ) {
          return false;
        }
        return opts?.rowFilter ? opts.rowFilter(tr) : true;
      });
      const detailByRow = new Map<HTMLTableRowElement, HTMLTableRowElement>();
      if (opts?.includeDetailSibling) {
        for (const tr of primaryRows) {
          const next = tr.nextElementSibling;
          if (next instanceof HTMLTableRowElement && next.classList.contains('battle-detail-row')) {
            detailByRow.set(tr, next);
          }
        }
      }
      primaryRows.sort((a, b) => {
        const aCell = a.children[col] as HTMLElement | undefined;
        const bCell = b.children[col] as HTMLElement | undefined;
        const av = aCell?.dataset.val ?? '';
        const bv = bCell?.dataset.val ?? '';
        if (isNum) {
          const na = av === '' ? (sortAsc ? 1e9 : -1e9) : Number(av);
          const nb = bv === '' ? (sortAsc ? 1e9 : -1e9) : Number(bv);
          return (na - nb) * (sortAsc ? 1 : -1);
        }
        return av.localeCompare(bv) * (sortAsc ? 1 : -1);
      });
      const emptyRow = tbody.querySelector('tr.stats-empty-row');
      for (const tr of primaryRows) {
        tbody.appendChild(tr);
        const detail = detailByRow.get(tr);
        if (detail) tbody.appendChild(detail);
      }
      if (emptyRow) tbody.appendChild(emptyRow);
      opts?.onSorted?.();
    });
  });
}

export function installMinispriteFallback(): void {
  const win = window as unknown as {__pkmnMinispriteFallback?: boolean};
  if (win.__pkmnMinispriteFallback) return;
  win.__pkmnMinispriteFallback = true;
  const applyFallback = () => {
    document.documentElement.classList.add('sprites-offline');
  };
  const probe = new Image();
  let settled = false;
  probe.onload = () => {
    settled = true;
  };
  probe.onerror = () => {
    settled = true;
    applyFallback();
  };
  probe.src = fmt.POKEMON_ICONS_URL;
  setTimeout(() => {
    if (!settled) applyFallback();
  }, 4000);
}

const HP_PCT_KEY = 'pkmn-live-hp-percent';

export function initHpPercentToggle(): void {
  const syncAria = (show: boolean) => {
    const val = show ? 'true' : 'false';
    for (const el of document.querySelectorAll('.hp-orbs')) {
      el.setAttribute('aria-pressed', val);
    }
  };
  const setShow = (show: boolean) => {
    document.documentElement.classList.toggle('show-hp-pct', show);
    syncAria(show);
    try {
      if (show) localStorage.setItem(HP_PCT_KEY, '1');
      else localStorage.removeItem(HP_PCT_KEY);
    } catch {}
  };
  let showHp = false;
  try {
    showHp = localStorage.getItem(HP_PCT_KEY) === '1';
  } catch {}
  document.documentElement.classList.toggle('show-hp-pct', showHp);
  syncAria(showHp);
  const win = window as unknown as {__pkmnHpOrbClick?: boolean};
  if (!win.__pkmnHpOrbClick) {
    win.__pkmnHpOrbClick = true;
    document.addEventListener('click', ev => {
      const t = ev.target as HTMLElement | null;
      if (t?.closest?.('.hp-orbs')) {
        setShow(!document.documentElement.classList.contains('show-hp-pct'));
      }
    });
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const t = ev.target as HTMLElement | null;
      if (t?.closest?.('.hp-orbs')) {
        ev.preventDefault();
        setShow(!document.documentElement.classList.contains('show-hp-pct'));
      }
    });
  }
}

export async function getJson<T = Record<string, unknown>>(
  url: string,
  opts?: {cache?: RequestCache}
): Promise<T> {
  const res = await fetch(url, {
    cache: opts?.cache ?? 'no-cache',
    headers: {Accept: 'application/json'},
  });
  const data = await res.json().catch(() => ({})) as T & {error?: string};
  if (!res.ok) {
    const msg = typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new HttpError(msg, res.status, data);
  }
  return data;
}

export async function postJson<T extends Record<string, unknown> = Record<string, unknown>>(
  url: string,
  body?: Record<string, unknown>
): Promise<T> {
  const headers: Record<string, string> = {Accept: 'application/json'};
  const init: RequestInit = {method: 'POST', headers};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({})) as T & {error?: string};
  if (!res.ok) {
    const msg = typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new HttpError(msg, res.status, data);
  }
  return data;
}

export function refreshRelativeTimestamps(
  rootEl: ParentNode | null | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
): void {
  if (!rootEl) return;
  rootEl.querySelectorAll('td[data-ts]').forEach(td => {
    const ts = Number(td.getAttribute('data-ts'));
    if (Number.isFinite(ts) && ts > 0) td.textContent = fmt.formatRelativeTime(nowSeconds, ts);
  });
}

export function bindExpandableRows(
  container: EventTarget | null | undefined,
  opts: {
    rowSelector: string;
    ignoreSelector?: string;
    requireExactKeyTarget?: boolean;
    onToggle: (row: HTMLTableRowElement) => void;
  }
): void {
  if (!container) return;
  const ignoreSelector = opts.ignoreSelector ?? 'a, button, input, label, .hp-orbs';
  container.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    if (!target || target.closest(ignoreSelector)) return;
    const row = target.closest<HTMLTableRowElement>(opts.rowSelector);
    if (row) opts.onToggle(row);
  });
  container.addEventListener('keydown', ev => {
    const keyEv = ev as KeyboardEvent;
    if (keyEv.key !== 'Enter' && keyEv.key !== ' ') return;
    const target = keyEv.target as Element | null;
    if (!target) return;
    if (opts.requireExactKeyTarget) {
      if (!target.matches(opts.rowSelector)) return;
      keyEv.preventDefault();
      opts.onToggle(target as HTMLTableRowElement);
      return;
    }
    if (target.closest(ignoreSelector)) return;
    const row = target.closest<HTMLTableRowElement>(opts.rowSelector);
    if (!row) return;
    keyEv.preventDefault();
    opts.onToggle(row);
  });
}

export function bindRadioTabs(opts: {
  radios: Iterable<HTMLInputElement>;
  onSelect: (value: string, radio: HTMLInputElement) => void;
  nav?: Element | null;
}): void {
  for (const radio of opts.radios) {
    radio.addEventListener('change', () => {
      if (radio.checked) opts.onSelect(radio.value, radio);
    });
  }
  if (opts.nav) bindHorizontalArrowNav(opts.nav);
}

export function placeAnchoredPopup(
  popup: HTMLElement,
  anchor: DOMRect | {left: number; right: number; top: number; bottom: number},
  opts?: {margin?: number; gap?: number; preferTop?: boolean}
): 'top' | 'bottom' {
  const margin = opts?.margin ?? 8;
  const gap = opts?.gap ?? 6;
  const rect = popup.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const centerX = (anchor.left + anchor.right) / 2;
  const left = Math.max(margin, Math.min(vw - rect.width - margin, centerX - rect.width / 2));
  const fitsAbove = anchor.top - gap - rect.height >= margin;
  const fitsBelow = anchor.bottom + gap + rect.height <= vh - margin;
  const placeTop = opts?.preferTop !== false
    ? (fitsAbove || !fitsBelow)
    : (!fitsBelow && fitsAbove);
  const top = placeTop
    ? Math.max(margin, anchor.top - gap - rect.height)
    : Math.min(vh - rect.height - margin, anchor.bottom + gap);
  popup.style.left = `${Math.round(left)}px`;
  popup.style.top = `${Math.round(top)}px`;
  return placeTop ? 'top' : 'bottom';
}

export function bindDismiss(
  onDismiss: () => void,
  opts?: {
    insideSelector?: string;
    onScroll?: boolean;
    onResize?: boolean;
    onEscape?: boolean;
    onOutsidePointer?: boolean;
  }
): () => void {
  const cleanups: Array<() => void> = [];
  if (opts?.onScroll !== false) {
    const h = () => onDismiss();
    window.addEventListener('scroll', h, true);
    cleanups.push(() => window.removeEventListener('scroll', h, true));
  }
  if (opts?.onResize !== false) {
    const h = () => onDismiss();
    window.addEventListener('resize', h);
    cleanups.push(() => window.removeEventListener('resize', h));
  }
  if (opts?.onEscape !== false) {
    const h = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onDismiss();
    };
    document.addEventListener('keydown', h);
    cleanups.push(() => document.removeEventListener('keydown', h));
  }
  if (opts?.onOutsidePointer !== false) {
    const h = (ev: PointerEvent) => {
      const target = ev.target instanceof Element ? ev.target : undefined;
      if (opts?.insideSelector && target?.closest(opts.insideSelector)) return;
      onDismiss();
    };
    document.addEventListener('pointerdown', h, true);
    cleanups.push(() => document.removeEventListener('pointerdown', h, true));
  }
  return () => {
    for (const c of cleanups) c();
  };
}

export function onJsonEvent<T>(
  es: EventSource,
  eventName: string,
  handler: (data: T) => void
): void {
  es.addEventListener(eventName, ev => {
    try {
      handler(JSON.parse((ev as MessageEvent<string>).data) as T);
    } catch {}
  });
}

export interface VisibilitySseHandle {
  close: () => void;
}

export function connectVisibilitySse(
  url: string,
  bind: (es: EventSource) => void,
  opts?: {pauseWhenHidden?: boolean; onForeground?: () => void}
): VisibilitySseHandle {
  if (typeof EventSource === 'undefined') return {close: () => {}};
  const pauseWhenHidden = opts?.pauseWhenHidden ?? true;
  let es: EventSource | undefined;
  let disposed = false;
  const closeConn = () => {
    if (!es) return;
    es.close();
    es = undefined;
  };
  const open = () => {
    if (disposed || es || (pauseWhenHidden && document.hidden)) return;
    es = new EventSource(url);
    bind(es);
  };
  const onVis = () => {
    if (disposed) return;
    if (document.hidden) {
      if (pauseWhenHidden) closeConn();
    } else {
      open();
      opts?.onForeground?.();
    }
  };
  const onPageShow = (ev: PageTransitionEvent) => {
    if (!disposed && ev.persisted && (!pauseWhenHidden || !document.hidden)) open();
  };
  open();
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', closeConn);
  window.addEventListener('pageshow', onPageShow);
  return {
    close() {
      disposed = true;
      closeConn();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', closeConn);
      window.removeEventListener('pageshow', onPageShow);
    },
  };
}

export function syncTopbarBanner(opts: {
  stale?: boolean;
  restarting?: boolean;
  runningTournament?: {id: string; name: string; href: string};
}): void {
  const existing = document.getElementById('topbar');
  const isManaged = (el: HTMLElement | null): boolean => Boolean(
    el && (
      el.classList.contains('restarting') ||
      el.querySelector('a[href^="/arena/tournaments/"]')
    )
  );
  if (existing && !isManaged(existing)) return;

  const tour = opts.runningTournament;
  const showRestart = !tour && Boolean(opts.restarting && !opts.stale);
  if (!tour && !showRestart) {
    existing?.remove();
    return;
  }

  let bar = existing;
  if (!bar) {
    const hdr = document.querySelector('header');
    if (!hdr) return;
    bar = document.createElement('div');
    bar.id = 'topbar';
    hdr.insertBefore(bar, hdr.firstChild);
  }
  if (tour) {
    bar.className = '';
    const link = document.createElement('a');
    link.href = tour.href;
    link.className = 'subtle';
    const badge = document.createElement('span');
    badge.textContent = '\u25cf LIVE';
    link.append(badge, ` ${tour.name}`);
    bar.replaceChildren(link);
  } else {
    bar.className = 'restarting';
    bar.textContent = fmt.ARENA_RESTART_BANNER_TEXT;
  }
}

const ARROW_NAV_IGNORE_SELECTOR =
  'input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"]';
const ARROW_NAV_OVERLAY_SELECTOR =
  'details#site-menu[open], dialog[open], [role="listbox"]:not(.hide)';
const ARROW_NAV_HIDDEN_SELECTOR = '.hide, [hidden], details:not([open])';

export function bindHorizontalArrowNav(
  target: Element | null | undefined | (() => Element | null | undefined)
): void {
  if (!target) return;
  if (typeof target !== 'function') {
    if (target.hasAttribute('data-arrow-nav')) return;
    target.setAttribute('data-arrow-nav', '1');
  }
  const resolveNav = typeof target === 'function' ? target : () => target;
  document.addEventListener('keydown', ev => {
    if (
      ev.defaultPrevented ||
      ev.isComposing ||
      ev.metaKey ||
      ev.ctrlKey ||
      ev.altKey ||
      ev.shiftKey
    ) {
      return;
    }
    const delta = ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0;
    if (delta === 0) return;

    const nav = resolveNav();
    if (!nav || !nav.isConnected || nav.closest(ARROW_NAV_HIDDEN_SELECTOR)) return;
    if (document.querySelector(ARROW_NAV_OVERLAY_SELECTOR)) return;

    const active = ev.target instanceof Element ? ev.target : document.activeElement;
    const inNavRadio =
      active instanceof HTMLInputElement && active.type === 'radio' && nav.contains(active);
    if (
      !inNavRadio &&
      ((active instanceof HTMLElement && active.isContentEditable) ||
        active?.closest('[contenteditable]:not([contenteditable="false"])') ||
        active?.closest(ARROW_NAV_IGNORE_SELECTOR))
    ) {
      return;
    }

    const radios = Array.from(
      nav.querySelectorAll<HTMLInputElement>('input[type="radio"]:not(:disabled)')
    ).filter(r => !r.closest('.hide, [hidden]'));
    if (radios.length > 0) {
      // Suppress native radio-group arrow wrap-around even when clamped at the ends.
      if (inNavRadio) ev.preventDefault();
      if (radios.length < 2) return;
      const idx = radios.findIndex(r => r.checked);
      if (idx === -1) return;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= radios.length) return;
      ev.preventDefault();
      const next = radios[nextIdx];
      next.checked = true;
      if (inNavRadio) next.focus({preventScroll: true});
      next.dispatchEvent(new Event('change', {bubbles: true}));
      if (inNavRadio && !next.isConnected) {
        resolveNav()?.querySelector<HTMLInputElement>('input[type="radio"]:checked')
          ?.focus({preventScroll: true});
      }
      return;
    }

    const links = Array.from(
      nav.querySelectorAll<HTMLAnchorElement>('a[href]:not([aria-disabled="true"])')
    ).filter(a => !a.closest('.hide, [hidden]'));
    if (links.length < 2) return;
    const idx = links.findIndex(a => a.getAttribute('aria-current') === 'page');
    if (idx === -1) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= links.length) return;
    ev.preventDefault();
    window.location.href = links[nextIdx].href;
  });
}
