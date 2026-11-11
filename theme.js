/* Applies the saved color theme before the page renders (no flash of the
   wrong theme). Kept in sync with src/ui/theme.ts. */
(function () {
  var themes = ['light', 'dark', 'midnight', 'sepia'];
  var t = 'system';
  try {
    t = localStorage.getItem('xtw-theme') || 'system';
  } catch (e) { /* storage disabled */ }
  if (themes.indexOf(t) < 0) t = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
})();
