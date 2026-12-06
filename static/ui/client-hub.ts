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
  fmt.bindExpandableRows(laddersSec, {
    rowSelector: 'tr.battle-row[data-slot]',
    ignoreSelector: 'a, button, input, select, label',
    onToggle: toggleSlot,
  });
});
