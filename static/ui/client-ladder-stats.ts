import * as client from './client';

(() => {
  const root = document.getElementById('ladder-stats') as HTMLDetailsElement | null;
  if (!root) return;
  client.installMinispriteFallback();

  const radios = root.querySelectorAll<HTMLInputElement>('input[name="ladder-stats-tab"]');
  const panes = root.querySelectorAll<HTMLElement>('[data-stats-pane]');
  const showPane = (val: string) => {
    panes.forEach(p => {
      p.classList.toggle('hide', p.getAttribute('data-stats-pane') !== val);
    });
  };
  client.bindRadioTabs({radios, onSelect: showPane});
  const initialRadio = Array.from(radios).find(r => r.checked) ?? radios[0];
  showPane(initialRadio ? initialRadio.value : 'run');

  client.bindExpandableRows(root, {
    rowSelector: 'tr.pool-row',
    ignoreSelector: 'a',
    onToggle: tr => {
      const id = tr.getAttribute('data-pool-id');
      if (!id) return;
      const detail = root.querySelector<HTMLElement>(
        `tr[data-pool-detail="${client.escapeAttr(id)}"]`
      );
      if (!detail) return;
      const open = detail.classList.toggle('hide') === false;
      tr.setAttribute('aria-expanded', open ? 'true' : 'false');
      const arrow = tr.querySelector('.battle-toggle');
      if (arrow) arrow.textContent = open ? '\u25be' : '\u25b8';
    },
  });

  root.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    const teamBtn = target?.closest<HTMLButtonElement>('button.pool-team-btn[data-pool-team]');
    if (teamBtn) {
      const key = teamBtn.getAttribute('data-pool-team');
      const detail = teamBtn.closest('tr[data-pool-detail]');
      if (!key || !detail) return;
      const panel = detail.querySelector<HTMLElement>(
        `.pool-team-paste[data-pool-paste="${client.escapeAttr(key)}"]`
      );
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
      client.flashCopyButton(copyBtn, text, {
        copiedLabel: 'Copied',
        durationMillis: 1500,
      }).catch(() => {});
    }
  });

  root.querySelectorAll<HTMLTableElement>('table.stats-table').forEach(table => {
    client.bindSortableTable(table, {includeDetailSibling: true});
  });
})();
