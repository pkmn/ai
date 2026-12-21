import * as client from './client';

const init = () => {
  const nav = document.querySelector('main > nav');
  if (nav) nav.classList.remove('hide');

  const projects = Array.from(document.querySelectorAll<HTMLElement>('.project'));
  const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="radio"]'));
  const applyFilter = (mode: string) => {
    for (const el of projects) {
      let hide = false;
      if (mode === 'active') hide = !el.dataset.active;
      else if (mode === 'inactive') hide = Boolean(el.dataset.active);
      el.classList.toggle('hide', hide);
    }
  };

  for (const r of radios) {
    r.addEventListener('change', () => applyFilter(r.id));
  }
  const checked = radios.find(r => r.checked);
  if (checked && checked.id !== 'all') applyFilter(checked.id);

  client.bindHorizontalArrowNav(nav);

  const checkHash = () => {
    if (!location.hash) return;
    let raw: string;
    try {
      raw = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    let el: HTMLElement | undefined = document.getElementById(raw) ?? undefined;
    if (!el) {
      const slug = raw.toLowerCase();
      el = projects.find(p => p.dataset.slug === slug);
    }
    if (el?.classList.contains('project')) {
      el.classList.remove('hide');
      el.scrollIntoView();
    }
  };
  window.addEventListener('hashchange', checkHash);
  checkHash();
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
