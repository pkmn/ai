import * as fmt from './format';

(() => {
  const root = document.getElementById('ladder-stats') as HTMLDetailsElement | null;
  if (!root) return;
  const sweep = fmt.installMinispriteFallback();

  const radios = root.querySelectorAll<HTMLInputElement>('input[name="ladder-stats-tab"]');
  const panes = root.querySelectorAll<HTMLElement>('[data-stats-pane]');
  const sync = () => {
    const checked = Array.from(radios).find(r => r.checked);
    const val = checked ? checked.value : 'fam';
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

  root.querySelectorAll<HTMLTableRowElement>('tr.pool-row').forEach(tr => {
    const toggle = () => {
      const id = tr.getAttribute('data-pool-id');
      if (!id) return;
      const detail = root.querySelector<HTMLElement>(`tr[data-pool-detail="${id}"]`);
      if (!detail) return;
      const open = detail.classList.toggle('hide') === false;
      tr.setAttribute('aria-expanded', open ? 'true' : 'false');
      const arrow = tr.querySelector('.battle-toggle');
      if (arrow) arrow.textContent = open ? '\u25be' : '\u25b8';
      if (open) sweep(detail);
    };
    tr.addEventListener('click', ev => {
      if ((ev.target as Element | null)?.closest('a')) return;
      toggle();
    });
    tr.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        toggle();
      }
    });
  });

  root.querySelectorAll<HTMLTableElement>('table.stats-table').forEach(table => {
    fmt.bindSortableTable(table, {includeDetailSibling: true});
  });
})();
