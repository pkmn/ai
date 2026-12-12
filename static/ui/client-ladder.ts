import * as fmt from './format';
import * as historyChart from './history-chart';

interface LadderHistoryPayload {
  psRef?: historyChart.PsLadderReference;
  history: Record<string, historyChart.HistoryChartSpec | undefined>;
}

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
  const matchmakingRoot = document.getElementById('matchmaking');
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

  const anchorInput = document.getElementById('anchor-elo') as HTMLInputElement | null;
  if (anchorInput) {
    const anchorMenu = document.getElementById('anchor-elo-menu');
    const thGxe = document.getElementById('th-gxe');
    const arenaGxeTitle =
      thGxe?.getAttribute('title') ??
      'Expected win percentage against active ladder field (RD 130)';
    const psGxeTitle =
      'Estimated PS GXE (expected win percentage against a random PS ladder player, RD 130)';

    const parsedHistory = fmt.readJsonScript<LadderHistoryPayload>('ladder-history-data');
    const psRef = parsedHistory?.psRef;
    const historySpecs = parsedHistory?.history ?? {};

    let anchorElo = historyChart.ARENA_ANCHOR_ELO;
    let renderedChartAnchor = historyChart.ARENA_ANCHOR_ELO;

    const getPresets = (): HTMLButtonElement[] =>
      anchorMenu
        ? Array.from(anchorMenu.querySelectorAll<HTMLButtonElement>('.anchor-preset'))
        : [];

    const syncPresetHighlight = () => {
      for (const btn of getPresets()) {
        const val = Number(btn.dataset.anchorPreset);
        const active = val === anchorElo;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
    };

    const placeMenu = () => {
      if (!anchorMenu || anchorMenu.classList.contains('hide')) return;
      const rect = anchorInput.getBoundingClientRect();
      const topbar = document.getElementById('topbar');
      const topbarBottom = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
      const wrapRect = anchorInput.closest('.table-wrap')?.getBoundingClientRect();
      if (
        (rect.width === 0 && rect.height === 0) ||
        rect.bottom <= topbarBottom ||
        rect.top >= window.innerHeight ||
        (wrapRect && (rect.right <= wrapRect.left || rect.left >= wrapRect.right))
      ) {
        anchorMenu.classList.add('hide');
        return;
      }
      anchorMenu.style.left = '0px';
      anchorMenu.style.top = '0px';
      const menuRect = anchorMenu.getBoundingClientRect();
      const pad = 8;
      const gap = 4;
      const minTop = topbarBottom + pad;
      const left = Math.max(
        pad,
        Math.min(window.innerWidth - menuRect.width - pad, rect.right - menuRect.width)
      );
      const belowTop = rect.bottom + gap;
      const top = belowTop + menuRect.height <= window.innerHeight - pad
        ? Math.max(minTop, belowTop)
        : Math.max(minTop, rect.top - menuRect.height - gap);
      anchorMenu.style.left = `${Math.round(left)}px`;
      anchorMenu.style.top = `${Math.round(top)}px`;
    };

    const openMenu = () => {
      if (!anchorMenu) return;
      syncPresetHighlight();
      anchorMenu.classList.remove('hide');
      placeMenu();
      window.requestAnimationFrame(placeMenu);
    };

    const closeMenu = () => {
      if (!anchorMenu) return;
      anchorMenu.classList.add('hide');
    };

    const syncUrl = () => {
      try {
        const url = new URL(window.location.href);
        if (anchorElo === historyChart.ARENA_ANCHOR_ELO) {
          url.searchParams.delete('anchor');
        } else {
          url.searchParams.set('anchor', String(anchorElo));
        }
        window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch {}
    };

    const applyAnchor = () => {
      const isShifted = anchorElo !== historyChart.ARENA_ANCHOR_ELO;
      const delta = anchorElo - historyChart.ARENA_ANCHOR_ELO;
      if (thGxe) thGxe.setAttribute('title', isShifted ? psGxeTitle : arenaGxeTitle);
      syncPresetHighlight();

      rows.forEach(row => {
        const baseElo = Number(row.dataset.elo);
        const se = Number(row.dataset.se);
        if (!Number.isFinite(baseElo) || !Number.isFinite(se)) return;
        const hasPlayed = Number(row.dataset.matches ?? '1') > 0;
        const eloTd = row.cells[2];
        if (eloTd && !row.dataset.anchor) {
          const nextElo = String(
            Math.round(historyChart.computeScaledElo(baseElo, anchorElo, hasPlayed))
          );
          const strong = eloTd.querySelector('strong');
          if (strong) {
            strong.textContent = nextElo;
          } else if (eloTd.firstChild?.nodeType === Node.TEXT_NODE) {
            eloTd.firstChild.nodeValue = `${nextElo} `;
          }
        }
        const gxeTd = row.cells[3];
        if (gxeTd) {
          if (!isShifted && row.dataset.gxe !== undefined) {
            gxeTd.textContent = `${row.dataset.gxe}%`;
          } else {
            gxeTd.textContent = `${historyChart.computeScaledGxe(
              baseElo,
              se,
              anchorElo,
              psRef,
              hasPlayed
            ).toFixed(1)}%`;
          }
          gxeTd.classList.toggle('gxe-est', isShifted && hasPlayed);
        }
        const secAnchor = row.querySelector<HTMLElement>('[data-secondary-anchor]');
        if (secAnchor) {
          secAnchor.setAttribute(
            'title',
            `Secondary active version (${anchorElo} Elo anchor)`
          );
        }
      });

      if (matchmakingRoot) {
        matchmakingRoot.dataset.anchorShift = String(delta);
        matchmakingRoot.querySelectorAll<HTMLElement>('td[data-elo]').forEach(td => {
          const baseElo = Number(td.dataset.elo);
          if (!Number.isFinite(baseElo)) return;
          const hasPlayed = Number(td.dataset.matches ?? '1') > 0;
          const eloEl = td.querySelector('.elo-val');
          if (eloEl) {
            eloEl.textContent = String(
              Math.round(historyChart.computeScaledElo(baseElo, anchorElo, hasPlayed))
            );
          }
        });
        matchmakingRoot.dispatchEvent(new Event('pkmn-anchor-change'));
      }

      if (statsRoot) {
        statsRoot.querySelectorAll<HTMLElement>('td[data-peak-elo]').forEach(td => {
          const basePeak = Number(td.dataset.peakElo);
          if (!Number.isFinite(basePeak)) return;
          const shifted = Math.round(basePeak + delta);
          td.dataset.val = String(shifted);
          const eloEl = td.querySelector('.elo-val');
          if (eloEl) eloEl.textContent = String(shifted);
        });
        statsRoot.querySelectorAll<HTMLElement>('tr[data-peak-elo]').forEach(tr => {
          const basePeak = Number(tr.dataset.peakElo);
          if (!Number.isFinite(basePeak)) return;
          const shifted = Math.round(basePeak + delta);
          const ci = tr.dataset.peakEloCi;
          const peakLine = `Peak Elo: ${shifted}${ci ? ` ±${ci}` : ''}`;
          const prevTitle = tr.getAttribute('title') ?? '';
          const nl = prevTitle.indexOf('\n');
          tr.setAttribute('title', nl >= 0 ? `${peakLine}${prevTitle.slice(nl)}` : peakLine);
        });
        statsRoot.querySelectorAll<HTMLElement>('tr[data-upset-winner-elo]').forEach(tr => {
          const wBase = Number(tr.dataset.upsetWinnerElo);
          const lBase = Number(tr.dataset.upsetLoserElo);
          const score = tr.dataset.upsetScore ?? '';
          if (!Number.isFinite(wBase) || !Number.isFinite(lBase)) return;
          tr.setAttribute(
            'title',
            `Largest pre-match Elo underdog win: ${Math.round(wBase + delta)} vs. ` +
            `${Math.round(lBase + delta)} (${score})`
          );
        });
      }

      if (historySec && anchorElo !== renderedChartAnchor) {
        renderedChartAnchor = anchorElo;
        historySec.querySelectorAll<HTMLElement>('.ver-pane[data-mode]').forEach(pane => {
          const paneMode = pane.dataset.mode;
          const spec = paneMode ? historySpecs[paneMode] : undefined;
          if (!spec) return;
          pane.innerHTML = String(historyChart.renderHistoryChartNode(spec, anchorElo));
        });
      }
    };

    const rawAnchor = new URLSearchParams(window.location.search).get('anchor')?.trim();
    if (rawAnchor && Number.isFinite(Number(rawAnchor))) {
      anchorElo = historyChart.clampAnchorElo(Number(rawAnchor));
      anchorInput.value = String(anchorElo);
      applyAnchor();
    } else {
      anchorInput.value = String(anchorElo);
    }

    let selectingPreset = false;
    const scheduleCloseIfUnfocused = () => {
      window.setTimeout(() => {
        if (selectingPreset) return;
        const focused = document.activeElement;
        if (focused !== anchorInput && !anchorMenu?.contains(focused)) {
          closeMenu();
        }
      }, 0);
    };

    const resetAnchor = () => {
      anchorElo = historyChart.ARENA_ANCHOR_ELO;
      anchorInput.value = String(anchorElo);
      applyAnchor();
      syncUrl();
      closeMenu();
      anchorInput.blur();
    };

    anchorInput.addEventListener('focus', openMenu);
    anchorInput.addEventListener('blur', scheduleCloseIfUnfocused);

    if (anchorMenu) {
      anchorMenu.addEventListener('pointerdown', () => {
        selectingPreset = true;
      });
      anchorMenu.addEventListener('pointercancel', () => {
        selectingPreset = false;
      });
      anchorMenu.addEventListener('mousedown', ev => {
        // Keep focus from dismissing the menu before click fires on the preset option.
        ev.preventDefault();
      });
      anchorMenu.addEventListener('focusout', scheduleCloseIfUnfocused);
      anchorMenu.addEventListener('keydown', ev => {
        const presets = getPresets();
        const idx = presets.indexOf(document.activeElement as HTMLButtonElement);
        if (ev.key === 'ArrowDown' && presets.length > 0) {
          ev.preventDefault();
          presets[(idx + 1 + presets.length) % presets.length].focus();
        } else if (ev.key === 'ArrowUp' && presets.length > 0) {
          ev.preventDefault();
          presets[(idx - 1 + presets.length) % presets.length].focus();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          resetAnchor();
        }
      });
      anchorMenu.addEventListener('click', ev => {
        selectingPreset = false;
        const target = ev.target as Element | null;
        const btn = target?.closest<HTMLButtonElement>('.anchor-preset');
        if (!btn) return;
        const val = Number(btn.dataset.anchorPreset);
        if (!Number.isFinite(val)) return;
        anchorElo = historyChart.clampAnchorElo(val);
        anchorInput.value = String(anchorElo);
        applyAnchor();
        syncUrl();
        closeMenu();
        anchorInput.blur();
      });
    }

    anchorInput.addEventListener('transitionend', placeMenu);
    window.addEventListener('scroll', placeMenu, {capture: true, passive: true});
    window.addEventListener('resize', placeMenu, {passive: true});

    anchorInput.addEventListener('input', () => {
      const parsed = Number(anchorInput.value);
      if (
        !Number.isFinite(parsed) ||
        parsed < historyChart.MIN_ANCHOR_ELO ||
        parsed > historyChart.MAX_ANCHOR_ELO
      ) {
        return;
      }
      anchorElo = Math.round(parsed);
      applyAnchor();
      syncUrl();
    });

    anchorInput.addEventListener('change', () => {
      const raw = anchorInput.value.trim();
      anchorElo = raw === ''
        ? historyChart.ARENA_ANCHOR_ELO
        : historyChart.clampAnchorElo(Number(raw));
      anchorInput.value = String(anchorElo);
      applyAnchor();
      syncUrl();
    });

    anchorInput.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        resetAnchor();
      } else if (ev.key === 'Enter') {
        closeMenu();
        anchorInput.blur();
      } else if (
        ev.key === 'Tab' &&
        !ev.shiftKey &&
        anchorMenu &&
        !anchorMenu.classList.contains('hide')
      ) {
        const firstPreset = getPresets()[0];
        if (firstPreset) {
          ev.preventDefault();
          firstPreset.focus();
        }
      }
    });
  }
})();
