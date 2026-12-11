'use strict';
// Updates from GitHub Releases (electron-updater). Checked once a few seconds after start and from Help > Check for
// Updates. A new version is downloaded in the background; the user is then asked "restart now / later" (never
// restarted in the middle of a measurement). "Later" installs it the next time the app quits.
// macOS can only install updates by itself in a Developer ID signed build. An unsigned Mac build instead says a new
// version is out and opens the Releases page.
const { app, dialog, shell } = require('electron');
const pkg = require('../package.json');

const REPO = 'hongh5982/SOUND-FOH';
const IS_MAC = process.platform === 'darwin';
// Set to true by the release workflow (extraMetadata) only when the Mac build was signed and notarized.
const CAN_INSTALL = !IS_MAC || pkg.macAutoUpdate === true;

const TEXT = {
  ko: {
    readyTitle: '새 버전 준비됨',
    ready: (v) => `SOUND FOH ${v} 버전을 받았습니다.`,
    readyDetail: '지금 다시 시작하면 새 버전으로 바뀝니다. 측정 중이면 "나중에"를 누르세요. 다음에 앱을 끌 때 설치됩니다.',
    restart: '지금 다시 시작', later: '나중에', ok: '확인',
    availTitle: '새 버전이 있습니다',
    avail: (v) => `SOUND FOH ${v} 버전이 나왔습니다.`,
    availDetail: '다운로드 페이지에서 새 버전을 내려받아 설치해 주세요.',
    openPage: '다운로드 페이지 열기',
    downloading: (v) => `SOUND FOH ${v} 버전을 받고 있습니다.`,
    downloadingDetail: '다 받으면 다시 알려 드릴게요. 그동안 계속 사용할 수 있습니다.',
    latest: (v) => `최신 버전입니다 (${v}).`,
    failed: '업데이트를 확인하지 못했습니다.',
    failedDetail: '인터넷 연결을 확인하고 나중에 다시 시도해 주세요.',
    dev: '개발 실행(npm start)에서는 업데이트를 확인하지 않습니다.',
  },
  en: {
    readyTitle: 'New version ready',
    ready: (v) => `SOUND FOH ${v} has been downloaded.`,
    readyDetail: 'Restart now to switch to the new version. If you are measuring, choose "Later": it will be installed the next time you quit the app.',
    restart: 'Restart Now', later: 'Later', ok: 'OK',
    availTitle: 'New version available',
    avail: (v) => `SOUND FOH ${v} is available.`,
    availDetail: 'Download and install the new version from the download page.',
    openPage: 'Open Download Page',
    downloading: (v) => `Downloading SOUND FOH ${v}.`,
    downloadingDetail: 'You will be asked when it is ready. You can keep using the app meanwhile.',
    latest: (v) => `You have the latest version (${v}).`,
    failed: 'Could not check for updates.',
    failedDetail: 'Check your internet connection and try again later.',
    dev: 'Updates are not checked in a development run (npm start).',
  },
};

let ctx = null;
let autoUpdater = null;
let manual = false; // the current check was started from the menu
let askedFor = null; // version already offered in this run (startup check does not ask twice)
let downloaded = null; // version downloaded and waiting to be installed

async function text() {
  let lang = 'en';
  try { lang = await ctx.getLang(); } catch { /* default */ }
  return TEXT[lang] || TEXT.en;
}

async function box(opts) {
  const w = ctx.getWindow();
  return w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts);
}

async function askRestart(version) {
  const t = await text();
  const { response } = await box({
    type: 'info', title: t.readyTitle, message: t.ready(version), detail: t.readyDetail,
    buttons: [t.restart, t.later], defaultId: 0, cancelId: 1, noLink: true,
  });
  if (response === 0) setImmediate(() => autoUpdater.quitAndInstall(true, true)); // silent install, then reopen
}

async function offerDownloadPage(version) {
  const t = await text();
  const { response } = await box({
    type: 'info', title: t.availTitle, message: t.avail(version), detail: t.availDetail,
    buttons: [t.openPage, t.later], defaultId: 0, cancelId: 1, noLink: true,
  });
  if (response === 0) shell.openExternal(`https://github.com/${REPO}/releases/tag/v${version}`);
}

function init(options) {
  ctx = options;
  if (ctx.isDev) return; // off in development runs
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.logger = null;
  autoUpdater.autoDownload = CAN_INSTALL;
  autoUpdater.autoInstallOnAppQuit = CAN_INSTALL;

  autoUpdater.on('update-available', async (info) => {
    const wasManual = manual;
    if (!CAN_INSTALL) {
      if (wasManual || askedFor !== info.version) {
        askedFor = info.version;
        await offerDownloadPage(info.version);
      }
    } else if (wasManual && downloaded !== info.version) {
      const t = await text();
      box({ type: 'info', title: t.availTitle, message: t.downloading(info.version), detail: t.downloadingDetail, buttons: [t.ok], noLink: true });
    }
    manual = false;
  });
  autoUpdater.on('update-not-available', async () => {
    if (manual) {
      manual = false;
      const t = await text();
      box({ type: 'info', title: 'SOUND FOH', message: t.latest(app.getVersion()), buttons: [t.ok], noLink: true });
    }
  });
  autoUpdater.on('update-downloaded', async (info) => {
    const first = downloaded !== info.version;
    downloaded = info.version;
    if (first || manual) await askRestart(info.version);
    manual = false;
  });
  // Offline or GitHub unreachable: silent on the automatic check; a short note only when asked from the menu.
  autoUpdater.on('error', async () => {
    if (manual) {
      manual = false;
      const t = await text();
      box({ type: 'warning', title: 'SOUND FOH', message: t.failed, detail: t.failedDetail, buttons: [t.ok], noLink: true });
    }
  });

  setTimeout(() => check(false), 5000);
}

async function check(fromMenu) {
  if (!ctx) return;
  if (ctx.isDev || !autoUpdater) {
    if (fromMenu) {
      const t = await text();
      box({ type: 'info', title: 'SOUND FOH', message: t.dev, buttons: [t.ok], noLink: true });
    }
    return;
  }
  if (fromMenu && downloaded) { // already downloaded: just ask again
    await askRestart(downloaded);
    return;
  }
  manual = !!fromMenu;
  try {
    await autoUpdater.checkForUpdates();
  } catch {
    // reported through the 'error' event
  }
}

module.exports = { init, check };
