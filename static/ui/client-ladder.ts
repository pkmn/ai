import * as fmt from './format';

(() => {
  const VER_KEY = 'pkmn-ladder-versions';
  const VALID_MODES = new Set(['active', 'best', 'all']);
  const verRadios = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[name="versions"]')
  );
  const verNav = verRadios[0]?.closest('nav');
  const hasVerFilter = Boolean(verNav && !verNav.classList.contains('hide'));
  const rows = Array.from(
    document.querySelectorAll<HTMLTableRowElement>('#standings .standings-table tbody tr')
  );
  const pager = document.getElementById('standings-pager');
  const prevBtn = document.getElementById('standings-pager-prev');
  const nextBtn = document.getElementById('standings-pager-next');
  const pageSize = Number(pager?.dataset.pageSize) || fmt.TABLE_PAGE_SIZE;
  const statsRoot = document.getElementById('ladder-stats');
  const historySec = document.getElementById('history');
  const matchupsSec = document.getElementById('matchups');

  const readSavedMode = (): string | undefined => {
    try {
      const saved = localStorage.getItem(VER_KEY);
      return saved && VALID_MODES.has(saved) ? saved : undefined;
    } catch {
      return undefined;
    }
  };

  const checked = verRadios.find(r => r.checked);
  let mode = checked ? checked.value : 'active';
  let page = 1;

  const syncRadios = () => {
    verRadios.forEach(r => { r.checked = r.value === mode; });
  };

  const matchesMode = (row: HTMLElement): boolean => {
    if (mode === 'all') return true;
    if (mode === 'best') return Boolean(row.dataset.best);
    return Boolean(row.dataset.active);
  };

  const syncVerSection = (sec: HTMLElement | null) => {
    if (!sec) return;
    let activeEmpty = true;
    sec.querySelectorAll<HTMLElement>('.ver-pane').forEach(pane => {
      const show = pane.dataset.mode === mode;
      pane.classList.toggle('hide', !show);
      if (show) activeEmpty = pane.dataset.empty === 'true';
    });
    sec.classList.toggle('hide', activeEmpty);
  };

  const applyStandings = () => {
    const matching = rows.filter(matchesMode);
    const state = fmt.updateTablePager(pager, page, matching.length, pageSize);
    page = state.page;
    const start = (page - 1) * pageSize;
    const visible = new Set(matching.slice(start, start + pageSize));
    rows.forEach(row => {
      row.classList.toggle('hide', !visible.has(row));
    });
  };

  const applyStats = () => {
    if (!statsRoot) return;
    statsRoot.querySelectorAll('table.stats-table tbody').forEach(tbody => {
      let visibleCount = 0;
      const emptyRow = tbody.querySelector('tr.stats-empty-row');
      Array.from(tbody.children).forEach(child => {
        const tr = child as HTMLElement;
        if (
          tr.classList.contains('battle-detail-row') ||
          tr.classList.contains('stats-empty-row')
        ) {
          return;
        }
        const show = matchesMode(tr);
        tr.classList.toggle('hide', !show);
        if (show) {
          visibleCount++;
        } else {
          const poolId = tr.getAttribute('data-pool-id');
          if (poolId) {
            const detail = tbody.querySelector(`tr[data-pool-detail="${poolId}"]`);
            if (detail) detail.classList.add('hide');
            tr.setAttribute('aria-expanded', 'false');
            const arrow = tr.querySelector('.battle-toggle');
            if (arrow) arrow.textContent = '\u25b8';
          }
        }
      });
      if (emptyRow) emptyRow.classList.toggle('hide', visibleCount > 0);
    });
  };

  const applyMode = () => {
    applyStandings();
    applyStats();
    syncVerSection(historySec);
    syncVerSection(matchupsSec);
  };

  if (hasVerFilter) {
    const saved = readSavedMode();
    if (saved) {
      mode = saved;
      syncRadios();
    }
    const syncFromStorage = () => {
      const next = readSavedMode() || 'active';
      if (next === mode) return;
      mode = next;
      page = 1;
      syncRadios();
      applyMode();
    };
    window.addEventListener('storage', ev => {
      if (ev.key !== VER_KEY && ev.key !== null) return;
      syncFromStorage();
    });
    window.addEventListener('pageshow', ev => {
      if (ev.persisted) syncFromStorage();
    });
  }

  if (mode !== 'active') applyMode();

  verRadios.forEach(r => r.addEventListener('change', () => {
    mode = r.value;
    page = 1;
    try { localStorage.setItem(VER_KEY, mode); } catch {}
    applyMode();
  }));

  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (page > 1) {
        page--;
        applyStandings();
      }
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      page++;
      applyStandings();
    });
  }

  const seasonSelect = document.getElementById('season-select') as HTMLSelectElement | null;
  if (seasonSelect) {
    seasonSelect.addEventListener('change', () => {
      if (seasonSelect.value) {
        window.location.href = seasonSelect.value;
      }
    });
  }

  fmt.bindHorizontalArrowNav(document.querySelector('main > nav[aria-label="Format"]'));
})();
