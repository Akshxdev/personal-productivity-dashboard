/*
 * Pre-paint returning-user gate for `/` (index.html).
 *
 * A local-only app has to remember a returning visitor without cookies, so the
 * only thing it writes is one localStorage flag. `?landing=1` is the explicit
 * "I want the landing page" escape hatch used by the Home links; it always
 * wins. This script is external and synchronous in <head> so it runs before
 * React mounts, and it never touches browser cookies.
 */
(function () {
  try {
    var params = new URLSearchParams(window.location.search || '');
    if (params.get('landing') === '1') return;
    if (window.localStorage.getItem('ppd.returning') !== '1') return;
    var target =
      window.location.protocol === 'file:' ? './dashboard.html' : '/dashboard';
    window.location.replace(target);
  } catch (_error) {
    // Storage or URL access can be refused; the landing page still renders.
  }
})();
