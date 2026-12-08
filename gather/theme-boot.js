/* Runs from the side panel head before the app paints. Must stay a classic
 * external script: extension pages block inline scripts (script-src 'self'). */
try {
  var stored = localStorage.getItem('gather-theme');
  var density = localStorage.getItem('gather-density') || 'comfortable';
  var theme = stored === 'light' || stored === 'dark'
    ? stored
    : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.density = density;
} catch (e) {
  /* localStorage can throw in locked-down profiles; the app still applies theme. */
}
