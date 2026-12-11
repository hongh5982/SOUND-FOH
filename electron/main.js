'use strict';
// SOUND FOH desktop app (Electron). The app itself is ../index.html, unchanged: the same file also runs on its own
// in Chrome or Edge. This file only gives it a window, a secure origin for the microphone and localStorage,
// the OS save dialog, menus, the bundled font and updates.
const { app, BrowserWindow, Menu, ipcMain, protocol, screen, session, shell, systemPreferences } = require('electron');
const fs = require('fs');
const path = require('path');
const updater = require('./updater');

const APP_ID = 'com.soundfoh.app';
const NAME = 'SOUND FOH';
const SCHEME = 'app';
const ORIGIN = `${SCHEME}://soundfoh`;
const START_URL = `${ORIGIN}/index.html`;
const ROOT = path.join(__dirname, '..'); // index.html lives here
const FONTS = path.join(__dirname, 'fonts'); // made by scripts/prepare-fonts.js
const ICON = path.join(__dirname, '..', 'build', 'icon.png');
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_DEV = !app.isPackaged;

app.setName(NAME); // menu and userData folder are "SOUND FOH" in development too
if (IS_WIN) app.setAppUserModelId(APP_ID); // taskbar pin, icon grouping and notifications match the installed shortcut

// A standard, secure scheme gives the page a fixed origin (app://soundfoh): getUserMedia needs a secure context, and
// localStorage stays in one place from run to run. Must be registered before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// One copy of the app: a second launch brings the existing window forward instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = mainWindow();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
  app.whenReady().then(start);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Serves app://soundfoh/index.html and the bundled font (app://soundfoh/_fonts/...). Nothing else.
function fileFor(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.host !== 'soundfoh') return null;
  const p = decodeURIComponent(u.pathname);
  if (p === '/' || p === '/index.html') return path.join(ROOT, 'index.html');
  if (p.startsWith('/_fonts/')) {
    const f = path.normalize(path.join(FONTS, p.slice('/_fonts/'.length)));
    if (f.startsWith(FONTS + path.sep)) return f;
  }
  return null;
}

async function serve(request) {
  const file = fileFor(request.url);
  if (!file) return new Response('Not found', { status: 404 });
  try {
    const body = await fs.promises.readFile(file);
    return new Response(body, {
      headers: { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

const isAppUrl = (url) => typeof url === 'string' && (url === ORIGIN || url.startsWith(ORIGIN + '/'));

function openExternal(url) {
  try {
    if (new URL(url).protocol === 'https:') shell.openExternal(url);
  } catch { /* not a URL: ignore */ }
}

function setupSession() {
  const ses = session.defaultSession;
  ses.protocol.handle(SCHEME, serve);

  // index.html asks Google Fonts for IBM Plex Sans KR. Answer with the copy inside the app, so the font is the same
  // with or without internet (and no request leaves the PC for it).
  ses.webRequest.onBeforeRequest(
    { urls: ['https://fonts.googleapis.com/*', 'https://fonts.gstatic.com/*'] },
    (details, callback) => {
      if (details.url.startsWith('https://fonts.googleapis.com/css')) {
        callback({ redirectURL: `${ORIGIN}/_fonts/fonts.css` });
      } else {
        callback({ cancel: true });
      }
    },
  );

  // Only the microphone (audio input) is allowed, and only for the app's own page.
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const types = details.mediaTypes || [];
    callback(permission === 'media' && isAppUrl(details.requestingUrl) && types.length > 0 && types.every((t) => t === 'audio'));
  });
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    // mediaType is 'audio' when the page asks about the mic, 'unknown' for device labels in enumerateDevices().
    return permission === 'media' && isAppUrl(origin) && details.mediaType !== 'video';
  });
  ses.setDevicePermissionHandler(() => false);

  // CSV and WAV files from <a download>: always ask where to save, with the OS "Save As" dialog, suggesting the
  // file name the page chose (sent by preload.js just before the download starts).
  ipcMain.on('sfoh:download-name', (event, href, name) => {
    event.returnValue = true;
    if (!isAppUrl(event.senderFrame && event.senderFrame.url)) return;
    if (typeof href !== 'string' || typeof name !== 'string' || href.length > 2048) return;
    downloadNames.set(href, name);
    if (downloadNames.size > 20) downloadNames.delete(downloadNames.keys().next().value);
  });
  ses.on('will-download', (event, item) => {
    const url = item.getURL();
    const name = safeFileName(downloadNames.get(url)) || item.getFilename();
    downloadNames.delete(url);
    const ext = path.extname(name).slice(1).toLowerCase();
    item.setSaveDialogOptions({
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: '*', extensions: ['*'] }] : [],
    });
  });
}

const downloadNames = new Map(); // blob: URL -> file name from <a download>

// A plain file name: no folders, no characters Windows or macOS refuse.
function safeFileName(name) {
  if (typeof name !== 'string') return '';
  const n = path.basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 200);
  return n === '.' || n === '..' ? '' : n;
}

let win = null;
const mainWindow = () => (win && !win.isDestroyed() ? win : null);

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    title: NAME,
    width: Math.min(1440, workArea.width),
    height: Math.min(900, workArea.height),
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0e1012', // same as the page, so there is no white flash
    show: false,
    icon: IS_MAC ? undefined : ICON, // window/taskbar icon (the installed .exe also carries build/icon.ico)
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      devTools: IS_DEV,
      spellcheck: false,
    },
  });
  const w = win;
  w.once('ready-to-show', () => w.show());
  w.on('page-title-updated', (e) => e.preventDefault()); // keep "SOUND FOH"

  // No new windows; https links open in the default browser.
  w.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) {
      e.preventDefault();
      openExternal(url);
    }
  });
  w.webContents.on('did-finish-load', () => refreshMenu());
  w.on('focus', () => refreshMenu());
  // Closing the window ends its page (and its renderer process), which stops the test signal and releases the mic.
  w.on('closed', () => { if (win === w) win = null; });

  w.loadURL(START_URL);
  return w;
}

// The app's own language (the page keeps it in localStorage 'sfoh.lang'); otherwise the OS language.
async function currentLang() {
  const w = mainWindow();
  if (w) {
    try {
      const v = await w.webContents.executeJavaScript("(()=>{try{return localStorage.getItem('sfoh.lang')}catch(e){return null}})()", true);
      if (v === 'ko' || v === 'en') return v;
    } catch { /* page not ready */ }
  }
  return /^ko/i.test(app.getLocale()) ? 'ko' : 'en';
}

const MENU = {
  ko: {
    about: `${NAME} 정보`, hide: `${NAME} 가리기`, hideOthers: '기타 가리기', showAll: '모두 보기', services: '서비스', quit: `${NAME} 종료`,
    edit: '편집', undo: '실행 취소', redo: '다시 실행', cut: '오려두기', copy: '복사', paste: '붙여넣기', selectAll: '전체 선택',
    view: '보기', reload: '새로고침', fullscreen: '전체 화면', devtools: '개발자 도구',
    window: '윈도우', minimize: '최소화', zoom: '확대/축소', close: '창 닫기',
    help: '도움말', checkUpdates: '업데이트 확인…',
  },
  en: {
    about: `About ${NAME}`, hide: `Hide ${NAME}`, hideOthers: 'Hide Others', showAll: 'Show All', services: 'Services', quit: `Quit ${NAME}`,
    edit: 'Edit', undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All',
    view: 'View', reload: 'Reload', fullscreen: 'Full Screen', devtools: 'Developer Tools',
    window: 'Window', minimize: 'Minimize', zoom: 'Zoom', close: 'Close Window',
    help: 'Help', checkUpdates: 'Check for Updates…',
  },
};

let menuLang = null;
function buildMenu(lang) {
  const t = MENU[lang];
  const template = [];
  if (IS_MAC) {
    template.push({
      label: NAME,
      submenu: [
        { role: 'about', label: t.about },
        { type: 'separator' },
        { role: 'services', label: t.services },
        { type: 'separator' },
        { role: 'hide', label: t.hide },
        { role: 'hideOthers', label: t.hideOthers },
        { role: 'unhide', label: t.showAll },
        { type: 'separator' },
        { role: 'quit', label: t.quit }, // Cmd+Q
      ],
    });
    // Without an Edit menu, Cmd+C / Cmd+V / Cmd+A do nothing in text fields on macOS.
    template.push({
      label: t.edit,
      submenu: [
        { role: 'undo', label: t.undo },
        { role: 'redo', label: t.redo },
        { type: 'separator' },
        { role: 'cut', label: t.cut },
        { role: 'copy', label: t.copy },
        { role: 'paste', label: t.paste },
        { role: 'selectAll', label: t.selectAll },
      ],
    });
  }
  const view = [
    { role: 'reload', label: t.reload },
    { role: 'togglefullscreen', label: t.fullscreen },
  ];
  if (IS_DEV) view.push({ type: 'separator' }, { role: 'toggleDevTools', label: t.devtools });
  template.push({ label: t.view, submenu: view });
  if (IS_MAC) {
    template.push({
      role: 'windowMenu',
      label: t.window,
      submenu: [
        { role: 'minimize', label: t.minimize },
        { role: 'zoom', label: t.zoom },
        { type: 'separator' },
        { role: 'close', label: t.close },
      ],
    });
  }
  const help = [{ label: t.checkUpdates, click: () => updater.check(true) }];
  if (!IS_MAC) help.push({ type: 'separator' }, { role: 'about', label: t.about });
  template.push({ role: 'help', label: t.help, submenu: help });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  menuLang = lang;
}

// Menus follow the language chosen in the app (checked when the page loads and when the window gets focus).
async function refreshMenu() {
  const lang = await currentLang();
  if (lang !== menuLang) buildMenu(lang);
}

async function start() {
  app.setAboutPanelOptions({
    applicationName: NAME,
    applicationVersion: app.getVersion(),
    version: '',
    copyright: '© SOUND FOH',
    iconPath: IS_MAC ? undefined : ICON,
  });
  setupSession();
  buildMenu(/^ko/i.test(app.getLocale()) ? 'ko' : 'en');

  // macOS: ask for the microphone before the window opens (shows the system prompt the first time).
  if (IS_MAC) {
    try { await systemPreferences.askForMediaAccess('microphone'); } catch { /* the page shows its own message */ }
  }

  if (!mainWindow()) createWindow(); // a second launch during the mic prompt may already have opened it
  updater.init({ getWindow: mainWindow, getLang: currentLang, isDev: IS_DEV });

  // macOS: clicking the Dock icon with no window open opens a new one.
  app.on('activate', () => {
    if (!mainWindow()) createWindow();
  });
}

// Windows (and Linux): closing the last window quits. macOS: the app stays in the Dock until Cmd+Q / Quit.
app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit();
});
