//! Updates from GitHub Releases (latest.json, signed with the update key). Checked once a few seconds after start
//! and from Help > Check for Updates. A new version is downloaded in the background, then the user is asked
//! "Restart now / Later": the app never restarts by itself in the middle of a measurement. "Later" installs it
//! when the app quits. Failures (offline, GitHub unreachable) are silent unless the user asked from the menu.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{lang, main_window, text, AppState};

pub struct Updates {
    /// The build carries the update key (and the updater plugin is loaded).
    enabled: bool,
    busy: AtomicBool,
    /// Downloaded and waiting: installed on "Restart now" or when the app quits.
    pending: Mutex<Option<(Update, Vec<u8>)>>,
}

impl Updates {
    pub fn new(enabled: bool) -> Self {
        Updates {
            enabled: enabled && !cfg!(debug_assertions),
            busy: AtomicBool::new(false),
            pending: Mutex::new(None),
        }
    }
}

fn state<R: Runtime>(app: &AppHandle<R>) -> &Updates {
    &app.state::<AppState>().inner().updates
}

fn note<R: Runtime>(app: &AppHandle<R>, message: String) {
    let t = text::update(lang(app));
    let mut d = app
        .dialog()
        .message(message)
        .title(crate::NAME)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCustom(t.ok.into()));
    if let Some(w) = main_window(app) {
        d = d.parent(&w);
    }
    d.show(|_| {});
}

/// First check, a few seconds after the app starts.
pub fn start<R: Runtime>(app: AppHandle<R>) {
    if !state(&app).enabled {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        run(app, false).await;
    });
}

/// Help > Check for Updates (manual = true).
pub fn check<R: Runtime>(app: AppHandle<R>, manual: bool) {
    let s = state(&app);
    if !s.enabled {
        if manual {
            let t = text::update(lang(&app));
            let msg = if cfg!(debug_assertions) {
                match lang(&app) {
                    text::Lang::Ko => {
                        "개발 실행(npm start)에서는 업데이트를 확인하지 않습니다.".to_string()
                    }
                    text::Lang::En => {
                        "Updates are not checked in a development run (npm start).".to_string()
                    }
                }
            } else {
                t.off.to_string()
            };
            note(&app, msg);
        }
        return;
    }
    if manual && s.pending.lock().unwrap().is_some() {
        ask_restart(&app);
        return;
    }
    tauri::async_runtime::spawn(run(app, manual));
}

async fn run<R: Runtime>(app: AppHandle<R>, manual: bool) {
    let s = state(&app);
    if s.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let t = text::update(lang(&app));
    let result = match app.updater() {
        Ok(u) => u.check().await,
        Err(e) => Err(e),
    };
    match result {
        Ok(Some(update)) => {
            if manual {
                note(&app, (t.downloading)(&update.version));
            }
            match update.download(|_, _| {}, || {}).await {
                Ok(bytes) => {
                    *s.pending.lock().unwrap() = Some((update, bytes));
                    ask_restart(&app);
                }
                Err(_) => {
                    if manual {
                        note(&app, t.failed.into());
                    }
                }
            }
        }
        Ok(None) => {
            if manual {
                note(&app, (t.latest)(&app.package_info().version.to_string()));
            }
        }
        Err(_) => {
            if manual {
                note(&app, t.failed.into());
            }
        }
    }
    s.busy.store(false, Ordering::SeqCst);
}

fn ask_restart<R: Runtime>(app: &AppHandle<R>) {
    let Some(version) = state(app)
        .pending
        .lock()
        .unwrap()
        .as_ref()
        .map(|(u, _)| u.version.clone())
    else {
        return;
    };
    let t = text::update(lang(app));
    let mut d = app
        .dialog()
        .message(format!("{}\n\n{}", (t.ready)(&version), t.ready_detail))
        .title(t.ready_title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            t.restart.into(),
            t.later.into(),
        ));
    if let Some(w) = main_window(app) {
        d = d.parent(&w);
    }
    let handle = app.clone();
    d.show(move |restart| {
        if restart {
            install_now(&handle);
        }
    });
}

fn install_now<R: Runtime>(app: &AppHandle<R>) {
    let Some((update, bytes)) = state(app).pending.lock().unwrap().take() else {
        return;
    };
    // Windows: starts the installer (which reopens the app) and exits. macOS: replaces the app, then we restart.
    match update.install(&bytes) {
        Ok(()) => app.restart(),
        Err(_) => note(app, text::update(lang(app)).failed.into()),
    }
}

/// The app is quitting: install an update the user put off. It opens again only when the user starts it.
pub fn install_on_exit<R: Runtime>(app: &AppHandle<R>) {
    let Some(s) = app.try_state::<AppState>() else {
        return;
    };
    let pending = s.updates.pending.lock().unwrap().take();
    if let Some((update, bytes)) = pending {
        let _ = update.restart_after_install(false).install(&bytes);
    }
}
