// Applied in `<head>` before first paint so a saved `localStorage` theme choice never flashes the
// OS default. Defaults to `'system'` (tracking `prefers-color-scheme`) when unset or unavailable.
(() => {
  try {
    const stored = localStorage.getItem('theme');
    const mode = stored === 'light' || stored === 'dark' ? stored : 'system';
    const dark =
      mode === 'dark' ||
      (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme-mode', mode);
  } catch {}
})();
