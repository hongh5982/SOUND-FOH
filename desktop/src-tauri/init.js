// Runs in the SOUND FOH desktop app before index.html's own scripts. index.html itself is not changed and still
// works on its own in Chrome or Edge; this only adds what a browser would otherwise provide.
(function () {
  'use strict';
  if (window.top !== window || window.__sfohDesktop) return;
  window.__sfohDesktop = true;
  var invoke = function (cmd, args, options) { return window.__TAURI_INTERNALS__.invoke(cmd, args, options); };

  // 1) Font: the IBM Plex Sans KR files shipped with the app. Added after index.html's Google Fonts link, so these
  //    faces take precedence and the font is the same with or without internet.
  function addFonts() {
    if (document.getElementById('sfoh-local-fonts')) return;
    var link = document.createElement('link');
    link.id = 'sfoh-local-fonts';
    link.rel = 'stylesheet';
    link.href = '/_fonts/fonts.css';
    (document.head || document.documentElement).appendChild(link);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addFonts);
  else addFonts();

  // 2) Saving CSV / WAV: index.html saves with <a download> on a blob: link. Web views do not show a Save dialog
  //    for that, so the file is handed to the app, which asks where to save it with the system dialog.
  window.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
    if (!a || !/^(blob|data):/.test(a.href)) return;
    e.preventDefault();
    var name = a.getAttribute('download') || 'download';
    fetch(a.href)
      .then(function (r) { return r.arrayBuffer(); })
      .then(function (buf) {
        return invoke('save_file', new Uint8Array(buf), { headers: { 'x-file-name': encodeURIComponent(name) } });
      })
      .catch(function (err) { console.error('save failed', err); });
  }, true);

  // 3) The language chosen in the app (localStorage 'sfoh.lang'), for the menus and update messages.
  var lastLang = null;
  function reportLang() {
    var v = null;
    try { v = localStorage.getItem('sfoh.lang'); } catch (e) { /* storage off */ }
    if ((v === 'ko' || v === 'en') && v !== lastLang) {
      lastLang = v;
      invoke('set_lang', { lang: v }).catch(function () {});
    }
  }
  window.addEventListener('load', reportLang);
  setInterval(reportLang, 1500);
})();
