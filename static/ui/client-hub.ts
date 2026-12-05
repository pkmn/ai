import * as fmt from './format';

fmt.bindAllClientTablePagers();

document.addEventListener('DOMContentLoaded', () => {
  const laddersSec = document.getElementById('ladders');
  if (!laddersSec) return;
  const toggleSlot = (row: Element) => {
    const slot = row.getAttribute('data-slot');
    if (!slot) return;
    const open = !row.classList.contains('expanded');
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
    laddersSec.querySelectorAll(`tr[data-season-for="${slot}"]`).forEach(sub => {
      sub.classList.toggle('hide', !open);
    });
  };
  laddersSec.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    if (target?.closest('a, button, input, select, label')) return;
    const row = target?.closest('tr.battle-row[data-slot]');
    if (row) toggleSlot(row);
  });
  laddersSec.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const target = ev.target as Element | null;
    if (target?.closest('a, button, input, select, label')) return;
    const row = target?.closest('tr.battle-row[data-slot]');
    if (row) {
      ev.preventDefault();
      toggleSlot(row);
    }
  });
});
