import * as fmt from './format';

(() => {
  const root = document.getElementById('ladder-stats') as HTMLDetailsElement | null;
  if (!root) return;
  const sweep = fmt.installMinispriteFallback();

  const radios = root.querySelectorAll<HTMLInputElement>('input[name="ladder-stats-tab"]');
  const panes = root.querySelectorAll<HTMLElement>('[data-stats-pane]');
  const sync = () => {
    const checked = Array.from(radios).find(r => r.checked) ?? radios[0];
    const val = checked ? checked.value : 'run';
    panes.forEach(p => {
      const show = p.getAttribute('data-stats-pane') === val;
      p.classList.toggle('hide', !show);
      if (show) sweep(p);
    });
  };
  radios.forEach(r => r.addEventListener('change', sync));
  root.addEventListener('toggle', () => {
    if (root.open) sweep(root);
  });
  sync();

  fmt.bindExpandableRows(root, {
    rowSelector: 'tr.pool-row',
    ignoreSelector: 'a',
    onToggle: tr => {
      const id = tr.getAttribute('data-pool-id');
      if (!id) return;
      const detail = root.querySelector<HTMLElement>(`tr[data-pool-detail="${id}"]`);
      if (!detail) return;
      const open = detail.classList.toggle('hide') === false;
      tr.setAttribute('aria-expanded', open ? 'true' : 'false');
      const arrow = tr.querySelector('.battle-toggle');
      if (arrow) arrow.textContent = open ? '\u25be' : '\u25b8';
      if (open) sweep(detail);
    },
  });

  const copyTimers = new WeakMap<HTMLButtonElement, number>();

  root.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    const teamBtn = target?.closest<HTMLButtonElement>('button.pool-team-btn[data-pool-team]');
    if (teamBtn) {
      const key = teamBtn.getAttribute('data-pool-team');
      const detail = teamBtn.closest('tr[data-pool-detail]');
      if (!key || !detail) return;
      const panel = detail.querySelector<HTMLElement>(`.pool-team-paste[data-pool-paste="${key}"]`);
      if (!panel) return;
      const willOpen = panel.classList.contains('hide');
      detail.querySelectorAll<HTMLElement>('.pool-team-paste').forEach(el => {
        el.classList.add('hide');
      });
      detail.querySelectorAll<HTMLButtonElement>('button.pool-team-btn').forEach(btn => {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('active');
      });
      if (willOpen) {
        panel.classList.remove('hide');
        teamBtn.setAttribute('aria-expanded', 'true');
        teamBtn.classList.add('active');
      }
      return;
    }

    const copyBtn = target?.closest<HTMLButtonElement>('button.pool-paste-copy');
    if (copyBtn) {
      const panel = copyBtn.closest('.pool-team-paste');
      const text = panel?.querySelector('pre')?.textContent ?? '';
      if (!text || !navigator.clipboard?.writeText) return;
      navigator.clipboard.writeText(text).then(() => {
        const prev = copyTimers.get(copyBtn);
        if (prev !== undefined) window.clearTimeout(prev);
        copyBtn.textContent = 'Copied';
        copyTimers.set(copyBtn, window.setTimeout(() => {
          copyBtn.textContent = 'Copy';
          copyTimers.delete(copyBtn);
        }, 1500));
      }).catch(() => {});
    }
  });

  root.querySelectorAll<HTMLTableElement>('table.stats-table').forEach(table => {
    fmt.bindSortableTable(table, {includeDetailSibling: true});
  });
})();
