// Site-wide chrome runtime: manual/system theme switching, local-timezone `<time>` and tooltip
// localization (`window.pkmnTime`), touch-only `title` popovers (`window.pkmnTooltip`), SSR
// account avatar error fallback, and header navigation menu dismissal.
type ThemeMode = 'system' | 'light' | 'dark';

interface PkmnTimeGlobal {
  date: (seconds: number) => string;
  dateTime: (seconds: number) => string;
  timestamp: (seconds: number) => string;
  text: (str: string) => string;
  localize: (root?: ParentNode) => void;
}

type ChromeWindow = Window & {
  setTheme?: () => void;
  pkmnTime?: PkmnTimeGlobal;
  pkmnTooltip?: {hide: () => void};
  __pkmnTouchTip?: number;
};

(() => {
  const win = window as ChromeWindow;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const THEME_KEY = 'theme';
  const THEME_LABELS: Record<ThemeMode, string> = {
    system: 'Theme: System',
    light: 'Theme: Light',
    dark: 'Theme: Dark',
  };

  const readThemeMode = (): ThemeMode => {
    try {
      const value = localStorage.getItem(THEME_KEY);
      return value === 'light' || value === 'dark' ? value : 'system';
    } catch {
      return 'system';
    }
  };

  const applyThemeMode = (mode: ThemeMode) => {
    const dark = mode === 'dark' || (mode === 'system' && media.matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme-mode', mode);
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      const label = THEME_LABELS[mode];
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label);
    }
    const frames = document.querySelectorAll<HTMLIFrameElement>('iframe.viewer-frame');
    for (const frame of frames) {
      frame.contentWindow?.postMessage({type: 'theme', dark}, '*');
    }
  };

  win.setTheme = () => {
    if (readThemeMode() === 'system') applyThemeMode('system');
  };
  applyThemeMode(readThemeMode());

  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const cur = readThemeMode();
      const order: ThemeMode[] = media.matches
        ? ['system', 'light', 'dark']
        : ['system', 'dark', 'light'];
      const next = order[(order.indexOf(cur) + 1) % order.length];
      try {
        if (next === 'system') localStorage.removeItem(THEME_KEY);
        else localStorage.setItem(THEME_KEY, next);
      } catch {}
      applyThemeMode(next);
    });
  }

  window.addEventListener('storage', ev => {
    if (ev.key === THEME_KEY || ev.key === null) applyThemeMode(readThemeMode());
  });

  const avatarImg = document.querySelector<HTMLImageElement>('#account-link img');
  if (avatarImg) {
    const onErr = () => {
      avatarImg.parentNode?.removeChild(avatarImg);
      document.getElementById('account-link')?.classList.remove('has-avatar');
    };
    avatarImg.addEventListener('error', onErr);
    if (avatarImg.complete && avatarImg.naturalWidth === 0) onErr();
  }

  const menu = document.getElementById('site-menu') as HTMLDetailsElement | null;
  if (menu) {
    document.addEventListener('click', ev => {
      if (menu.open && ev.target instanceof Node && !menu.contains(ev.target)) {
        menu.open = false;
      }
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && menu.open) {
        menu.open = false;
        menu.querySelector<HTMLElement>('summary')?.focus();
      }
    });
  }

  // Local-timezone formatting for SSR UTC `<time data-epoch>` and `[data-title-tmpl]` tooltips.
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  let tzFmt: Intl.DateTimeFormat | undefined;
  try {
    if (typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
      tzFmt = new Intl.DateTimeFormat(undefined, {timeZoneName: 'short'});
    }
  } catch {}
  const tzOf = (d: Date) => {
    if (!tzFmt) return '';
    try {
      for (const part of tzFmt.formatToParts(d)) {
        if (part.type === 'timeZoneName') return part.value;
      }
    } catch {}
    return '';
  };
  const date = (seconds: number) => ymd(new Date(seconds * 1000));
  const dateTime = (seconds: number) => {
    const d = new Date(seconds * 1000);
    const tz = tzOf(d);
    return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}${tz ? ` ${tz}` : ''}`;
  };
  const timestamp = (seconds: number) => {
    const d = new Date(seconds * 1000);
    const tz = tzOf(d);
    return (
      `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
      `${tz ? ` ${tz}` : ''}`
    );
  };
  const fmtBy = (seconds: number, format: string | null) =>
    format === 'date'
      ? date(seconds)
      : format === 'datetime'
        ? dateTime(seconds)
        : timestamp(seconds);
  const text = (str: string) => {
    if (!str) return str;
    return String(str).replace(
      /\b(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? UTC\b/g,
      (_, y: string, mo: string, da: string, hr: string, mi: string, sc?: string) => {
        const s = Math.floor(
          Date.UTC(
            Number(y),
            Number(mo) - 1,
            Number(da),
            Number(hr),
            Number(mi),
            sc ? Number(sc) : 0
          ) / 1000
        );
        return sc ? timestamp(s) : dateTime(s);
      }
    );
  };
  const applyTime = (el: Element) => {
    const raw = el.getAttribute('data-epoch');
    if (!raw) return;
    const s = Number(raw);
    if (Number.isFinite(s)) el.textContent = fmtBy(s, el.getAttribute('data-fmt'));
  };
  const applyTitle = (el: Element) => {
    const tmpl = el.getAttribute('data-title-tmpl');
    const raw = el.getAttribute('data-title-epochs');
    if (!tmpl || !raw) return;
    const eps = raw.split(',');
    const title = tmpl.replace(/\{(\d+)(?::(date|datetime))?\}/g, (_, i: string, f?: string) => {
      const r = eps[Number(i)];
      const s = r ? Number(r) : NaN;
      return Number.isFinite(s) ? fmtBy(s, f ?? null) : '';
    });
    el.setAttribute('title', title);
  };
  const localize = (rootNode?: ParentNode) => {
    const scope = rootNode ?? document;
    if (scope !== document && scope instanceof Element) {
      if (scope.tagName === 'TIME' && scope.hasAttribute('data-epoch')) applyTime(scope);
      if (scope.hasAttribute('data-title-tmpl')) applyTitle(scope);
    }
    scope.querySelectorAll('time[data-epoch]').forEach(applyTime);
    scope.querySelectorAll('[data-title-tmpl][data-title-epochs]').forEach(applyTitle);
  };

  const pkmnTime: PkmnTimeGlobal = {date, dateTime, timestamp, text, localize};
  win.pkmnTime = pkmnTime;
  pkmnTime.localize(document);

  // Touch-only anchored popover for native `title` attributes (mobile browsers never surface them).
  if (win.__pkmnTouchTip) return;
  win.__pkmnTouchTip = 1;
  let lastPtr = '';
  let tip: HTMLDivElement | undefined;
  let textEl: HTMLDivElement | undefined;
  let arrow: HTMLSpanElement | undefined;
  let activeEl: Element | undefined;
  let activeText = '';
  let open = false;
  let tapX = 0;
  const INTERACTIVE = 'a,button,summary,input,select,textarea,label,iframe,.hp-orbs';
  const CUSTOM_TIP = '.tp-bar,.sc-dot,.ai-chart-plot';

  const ensureTip = () => {
    if (tip) return;
    tip = document.createElement('div');
    tip.id = 'pkmn-tooltip';
    tip.className = 'pkmn-tooltip hide';
    tip.setAttribute('role', 'tooltip');
    textEl = document.createElement('div');
    textEl.className = 'pkmn-tooltip-text';
    arrow = document.createElement('span');
    arrow.className = 'pkmn-tooltip-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    tip.appendChild(textEl);
    tip.appendChild(arrow);
    document.body.appendChild(tip);
  };

  const hide = () => {
    if (activeEl) {
      activeEl.removeAttribute('data-tip-active');
      activeEl = undefined;
    }
    activeText = '';
    if (tip) tip.classList.add('hide');
    open = false;
  };

  const place = () => {
    if (!open || !tip || !arrow) return;
    if (!activeEl?.isConnected) {
      hide();
      return;
    }
    const r = activeEl.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      hide();
      return;
    }
    tip.style.left = '0px';
    tip.style.top = '0px';
    const pr = tip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 9;
    const ax = r.width > 160 && tapX > 0
      ? Math.max(r.left + margin, Math.min(r.right - margin, tapX))
      : r.left + r.width / 2;
    const left = Math.max(margin, Math.min(vw - pr.width - margin, ax - pr.width / 2));
    const bar = document.getElementById('topbar');
    const minTop = bar ? Math.max(margin, bar.getBoundingClientRect().bottom + 4) : margin;
    let top = r.top - pr.height - gap;
    let side = 'top';
    if (top < minTop) {
      top = r.bottom + gap;
      side = 'bottom';
    }
    if (top + pr.height > vh - margin) {
      top = Math.max(minTop, vh - pr.height - margin);
    }
    tip.setAttribute('data-side', side);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    const arrowX = Math.max(10, Math.min(pr.width - 18, ax - left - 4));
    arrow.style.left = `${Math.round(arrowX)}px`;
  };

  const findTip = (node: Node): {el: Element; text: string} | undefined => {
    let cur: Node | null = node;
    while (cur?.nodeType === 1 && cur !== document.documentElement) {
      const el = cur as Element;
      const t = el.getAttribute('title');
      if (t?.trim()) return {el, text: t.trim()};
      if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
        for (let c = el.firstChild; c; c = c.nextSibling) {
          if (
            c.nodeType === 1 &&
            (c as Element).tagName.toLowerCase() === 'title' &&
            c.textContent?.trim()
          ) {
            return {el, text: c.textContent.trim()};
          }
        }
      }
      cur = el.parentElement ?? el.parentNode;
    }
    return undefined;
  };

  document.addEventListener('pointerdown', ev => {
    lastPtr = ev.pointerType || '';
    if (open) {
      const target = ev.target instanceof Node
        ? (ev.target.nodeType === 3 ? ev.target.parentElement : ev.target)
        : null;
      if (
        target instanceof Element &&
        (target.closest(CUSTOM_TIP) || target.closest(INTERACTIVE))
      ) {
        hide();
      }
    }
  }, true);

  if (!('PointerEvent' in window)) {
    document.addEventListener('touchstart', () => {
      lastPtr = 'touch';
    }, {capture: true, passive: true});
  }

  document.addEventListener('click', ev => {
    if (lastPtr !== 'touch' && lastPtr !== 'pen') {
      if (open) hide();
      return;
    }
    const rawTarget = ev.target instanceof Node
      ? (ev.target.nodeType === 3 ? ev.target.parentElement : ev.target)
      : null;
    if (!(rawTarget instanceof Element)) {
      hide();
      return;
    }
    if (rawTarget.closest(CUSTOM_TIP) || rawTarget.closest(INTERACTIVE)) {
      hide();
      return;
    }
    const found = findTip(rawTarget);
    if (!found) {
      hide();
      return;
    }
    const same = found.el === activeEl ||
      (Boolean(activeEl) && !activeEl!.isConnected && found.text === activeText);
    if (same && open) {
      hide();
      return;
    }
    hide();
    ensureTip();
    activeEl = found.el;
    activeText = found.text;
    if (activeEl.tagName !== 'TR') activeEl.setAttribute('data-tip-active', 'true');
    textEl!.textContent = found.text;
    tip!.classList.remove('hide');
    open = true;
    tapX = ev.clientX || 0;
    place();
    if (window.requestAnimationFrame) window.requestAnimationFrame(place);
  });

  window.addEventListener('scroll', hide, {capture: true, passive: true});
  window.addEventListener('resize', hide, {passive: true});
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') hide();
  });
  win.pkmnTooltip = {hide};
})();
