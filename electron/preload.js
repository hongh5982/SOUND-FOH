'use strict';
// Exposes nothing to the page (no contextBridge API). It only watches clicks on <a download> links, which index.html
// uses to save CSV and WAV files, and tells the main process the file name the page chose: for blob: links under the
// app:// origin Chromium would otherwise suggest just "download" in the Save dialog.
const { ipcRenderer } = require('electron');

window.addEventListener('click', (e) => {
  const a = e.target && typeof e.target.closest === 'function' ? e.target.closest('a[download]') : null;
  const name = a && a.getAttribute('download');
  if (name && a.href) ipcRenderer.sendSync('sfoh:download-name', String(a.href), String(name));
}, true);
