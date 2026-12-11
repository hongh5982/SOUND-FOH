//! SOUND FOH desktop app. The app itself is the repository's index.html, unchanged, shown in the system web view
//! (WebView2 on Windows, WebKit on macOS). This file gives it a window, menus, microphone permission, a Save dialog,
//! a single running copy and updates.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{
    AppHandle, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

mod text;
mod updates;

use text::Lang;

pub(crate) const NAME: &str = "SOUND FOH";
const MAIN: &str = "main";
const INIT_JS: &str = include_str!("../init.js");

/// App-wide state.
pub(crate) struct AppState {
    /// Language chosen in the app (localStorage 'sfoh.lang', reported by init.js), else the OS language.
    pub lang: Mutex<Lang>,
    /// The window is closing because the user closed it (macOS: keep running in the Dock).
    closed_by_user: AtomicBool,
    pub updates: updates::Updates,
}

pub(crate) fn lang<R: Runtime>(app: &AppHandle<R>) -> Lang {
    *app.state::<AppState>().lang.lock().unwrap()
}

pub(crate) fn main_window<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    app.get_webview_window(MAIN)
}

fn is_app_url(url: &tauri::Url) -> bool {
    // index.html is served from tauri://localhost (macOS, Linux) or http(s)://tauri.localhost (Windows).
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

fn open_external<R: Runtime>(app: &AppHandle<R>, url: &tauri::Url) {
    if url.scheme() == "https" {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

/// Opens the app window (or brings it forward if it is already open).
pub(crate) fn show_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    // 1440 x 900, but never larger than the screen's work area.
    let (mut width, mut height) = (1440.0_f64, 900.0_f64);
    if let Ok(Some(m)) = app.primary_monitor() {
        let area = m.work_area();
        let scale = m.scale_factor();
        width = width.min(area.size.width as f64 / scale);
        height = height.min(area.size.height as f64 / scale);
    }
    let handle = app.clone();
    let nav_handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title(NAME)
        .inner_size(width, height)
        .min_inner_size(1024.0, 700.0)
        .center()
        .background_color(tauri::window::Color(0x0e, 0x10, 0x12, 0xff)) // the page's colour: no white flash
        .visible(false)
        .initialization_script(INIT_JS)
        // Only the microphone; camera, location, notifications and the rest are refused.
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone => PermissionResponse::Allow,
            _ => PermissionResponse::Deny,
        })
        // The page never leaves the app; https links open in the default browser.
        .on_navigation(move |url| {
            if is_app_url(url) {
                true
            } else {
                open_external(&nav_handle, url);
                false
            }
        })
        .on_new_window(move |url, _| {
            open_external(&handle, &url);
            NewWindowResponse::Deny
        })
        .on_page_load(|w, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let _ = w.show();
            }
        });
    match builder.build() {
        Ok(w) => {
            // Safety net in case the page load event never arrives.
            let w2 = w.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let _ = w2.show();
            });
        }
        Err(e) => eprintln!("could not open the window: {e}"),
    }
}

// ---------- commands called by init.js ----------

/// Saves a file from the page (CSV, WAV) with the system Save dialog. Body: the file's bytes;
/// header x-file-name: the name the page chose (URI-encoded).
#[tauri::command]
async fn save_file<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            percent_encoding::percent_decode_str(v)
                .decode_utf8_lossy()
                .into_owned()
        })
        .map(|v| safe_file_name(&v))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "download".into());
    let ext = std::path::Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mut dialog = app.dialog().file().set_file_name(&name).set_parent(&window);
    if !ext.is_empty() {
        dialog = dialog.add_filter(ext.to_ascii_uppercase(), &[ext.as_str()]);
    }
    if let Ok(dir) = app.path().download_dir() {
        dialog = dialog.set_directory(dir);
    }
    let Some(path) = dialog.blocking_save_file() else {
        return Ok(false); // cancelled
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, data).map_err(|e| e.to_string())?;
    Ok(true)
}

/// A plain file name: no folders, no characters Windows or macOS refuse.
fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().chars().take(200).collect::<String>();
    if cleaned == "." || cleaned == ".." {
        String::new()
    } else {
        cleaned
    }
}

#[tauri::command]
fn set_lang<R: Runtime>(app: AppHandle<R>, lang: String) {
    let Some(new) = Lang::parse(&lang) else {
        return;
    };
    let changed = {
        let state = app.state::<AppState>();
        let mut cur = state.lang.lock().unwrap();
        let changed = *cur != new;
        *cur = new;
        changed
    };
    if changed {
        if let Ok(menu) = build_menu(&app, new) {
            let _ = app.set_menu(menu);
        }
    }
}

// ---------- menus ----------

const ID_UPDATES: &str = "check-updates";
const ID_RELOAD: &str = "reload";
const ID_FULLSCREEN: &str = "fullscreen";
const ID_DEVTOOLS: &str = "devtools";
const ID_QUIT: &str = "quit";

fn build_menu<R: Runtime>(app: &AppHandle<R>, lang: Lang) -> tauri::Result<Menu<R>> {
    let t = text::menu(lang);
    let menu = Menu::new(app)?;
    let about = AboutMetadata {
        name: Some(NAME.into()),
        version: Some(app.package_info().version.to_string()),
        copyright: Some("© SOUND FOH".into()),
        ..Default::default()
    };

    #[cfg(target_os = "macos")]
    {
        // App menu. Quit is our own item (Cmd+Q) so that it always quits, also with no window open.
        let app_menu = Submenu::with_items(
            app,
            NAME,
            true,
            &[
                &PredefinedMenuItem::about(app, Some(t.about), Some(about.clone()))?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::services(app, Some(t.services))?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::hide(app, Some(t.hide))?,
                &PredefinedMenuItem::hide_others(app, Some(t.hide_others))?,
                &PredefinedMenuItem::show_all(app, Some(t.show_all))?,
                &PredefinedMenuItem::separator(app)?,
                &MenuItem::with_id(app, ID_QUIT, t.quit, true, Some("CmdOrCtrl+Q"))?,
            ],
        )?;
        menu.append(&app_menu)?;
        // Without an Edit menu, Cmd+C / Cmd+V / Cmd+A do nothing in text fields on macOS.
        let edit = Submenu::with_items(
            app,
            t.edit,
            true,
            &[
                &PredefinedMenuItem::undo(app, Some(t.undo))?,
                &PredefinedMenuItem::redo(app, Some(t.redo))?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::cut(app, Some(t.cut))?,
                &PredefinedMenuItem::copy(app, Some(t.copy))?,
                &PredefinedMenuItem::paste(app, Some(t.paste))?,
                &PredefinedMenuItem::select_all(app, Some(t.select_all))?,
            ],
        )?;
        menu.append(&edit)?;
    }

    let view = Submenu::new(app, t.view, true)?;
    view.append(&MenuItem::with_id(
        app,
        ID_RELOAD,
        t.reload,
        true,
        Some("CmdOrCtrl+R"),
    )?)?;
    #[cfg(target_os = "macos")]
    view.append(&PredefinedMenuItem::fullscreen(app, Some(t.fullscreen))?)?;
    #[cfg(not(target_os = "macos"))]
    view.append(&MenuItem::with_id(
        app,
        ID_FULLSCREEN,
        t.fullscreen,
        true,
        Some("F11"),
    )?)?;
    if cfg!(debug_assertions) {
        view.append(&PredefinedMenuItem::separator(app)?)?;
        view.append(&MenuItem::with_id(
            app,
            ID_DEVTOOLS,
            t.devtools,
            true,
            Some("CmdOrCtrl+Alt+I"),
        )?)?;
    }
    menu.append(&view)?;

    #[cfg(target_os = "macos")]
    {
        let window = Submenu::with_items(
            app,
            t.window,
            true,
            &[
                &PredefinedMenuItem::minimize(app, Some(t.minimize))?,
                &PredefinedMenuItem::maximize(app, Some(t.zoom))?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::close_window(app, Some(t.close))?,
            ],
        )?;
        menu.append(&window)?;
    }

    let help = Submenu::new(app, t.help, true)?;
    help.append(&MenuItem::with_id(
        app,
        ID_UPDATES,
        t.check_updates,
        true,
        None::<&str>,
    )?)?;
    #[cfg(not(target_os = "macos"))]
    {
        help.append(&PredefinedMenuItem::separator(app)?)?;
        help.append(&MenuItem::with_id(
            app,
            "about",
            t.about,
            true,
            None::<&str>,
        )?)?;
    }
    menu.append(&help)?;
    let _ = about;
    Ok(menu)
}

fn on_menu<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    match event.id().as_ref() {
        ID_UPDATES => updates::check(app.clone(), true),
        ID_QUIT => app.exit(0),
        ID_RELOAD => {
            if let Some(w) = main_window(app) {
                let _ = w.reload();
            }
        }
        ID_FULLSCREEN => {
            if let Some(w) = main_window(app) {
                let on = w.is_fullscreen().unwrap_or(false);
                let _ = w.set_fullscreen(!on);
            }
        }
        #[cfg(debug_assertions)]
        ID_DEVTOOLS => {
            if let Some(w) = main_window(app) {
                w.open_devtools();
            }
        }
        "about" => {
            let msg = format!("{NAME} {}\n© SOUND FOH", app.package_info().version);
            let mut d = app
                .dialog()
                .message(msg)
                .title(text::menu(lang(app)).about)
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::Ok);
            if let Some(w) = main_window(app) {
                d = d.parent(&w);
            }
            d.show(|_| {});
        }
        _ => {}
    }
}

// ---------- start ----------

#[cfg(windows)]
fn set_app_user_model_id(id: &str) {
    // Taskbar pinning, icon grouping and notifications go by this ID; the installer's shortcuts use the same one.
    use windows::core::HSTRING;
    unsafe {
        let _ =
            windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(id));
    }
}

/// macOS: ask for the microphone before the window opens (the system prompt appears the first time only).
#[cfg(target_os = "macos")]
fn ask_microphone_then<F: FnOnce() + Send + 'static>(then: F) {
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
    let Some(audio) = (unsafe { AVMediaTypeAudio }) else {
        return then();
    };
    let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(audio) };
    if status != AVAuthorizationStatus::NotDetermined {
        return then();
    }
    let then = Mutex::new(Some(then));
    let block = block2::RcBlock::new(move |_granted: objc2::runtime::Bool| {
        if let Some(f) = then.lock().unwrap().take() {
            f();
        }
    });
    unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(audio, &block) };
}

pub fn run() {
    #[cfg(windows)]
    set_app_user_model_id("com.soundfoh.app");

    let context = tauri::generate_context!();
    // Updates are on only when the build carries the update signing key's public half (see the release workflow).
    let updater_key = context
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false);

    let mut builder = tauri::Builder::default()
        // One copy of the app: a second launch brings the existing window forward instead.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    if updater_key {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    let app = builder
        .manage(AppState {
            lang: Mutex::new(Lang::from_os()),
            closed_by_user: AtomicBool::new(false),
            updates: updates::Updates::new(updater_key),
        })
        .invoke_handler(tauri::generate_handler![save_file, set_lang])
        .on_menu_event(on_menu)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                window
                    .app_handle()
                    .state::<AppState>()
                    .closed_by_user
                    .store(true, Ordering::SeqCst);
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            app.set_menu(build_menu(&handle, lang(&handle))?)?;
            #[cfg(target_os = "macos")]
            {
                let h = handle.clone();
                ask_microphone_then(move || {
                    let h2 = h.clone();
                    let _ = h.run_on_main_thread(move || show_window(&h2));
                });
            }
            #[cfg(not(target_os = "macos"))]
            show_window(&handle);
            updates::start(handle);
            Ok(())
        })
        .build(context)
        .expect("error while starting SOUND FOH");

    app.run(|app, event| match event {
        // The window was closed. Windows: the app quits. macOS: it stays in the Dock until Cmd+Q.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            let by_user = app
                .state::<AppState>()
                .closed_by_user
                .swap(false, Ordering::SeqCst);
            if cfg!(target_os = "macos") && by_user {
                api.prevent_exit();
            }
        }
        // macOS: clicking the Dock icon with no window open opens a new one.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            if main_window(app).is_none() {
                show_window(app);
            }
        }
        // A downloaded update the user put off ("Later") is installed as the app quits.
        RunEvent::Exit => updates::install_on_exit(app),
        _ => {}
    });
}
