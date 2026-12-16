mod audio;
mod console;
mod eapo;
mod mac_eq;
mod phone;

pub use eapo::helper_main;

use audio::{AudioCtl, DeviceList, Layout, TakeStatus};
use tauri::ipc::Response;
use tauri::{Manager, State};

// Commands that wait on the audio thread or the OS are async so they never hold up the window.
#[tauri::command]
async fn list_devices() -> Result<DeviceList, String> {
    audio::list_devices()
}

#[tauri::command]
async fn tone_start(ctl: State<'_, AudioCtl>, device: String, volume: f32, both: Option<bool>) -> Result<(), String> {
    ctl.tone_start(device, volume, !both.unwrap_or(false))
}

#[tauri::command]
fn tone_volume(ctl: State<AudioCtl>, volume: f32) {
    ctl.tone_volume(volume)
}

#[tauri::command]
fn tone_stop(ctl: State<AudioCtl>) {
    ctl.tone_stop()
}

#[tauri::command]
async fn meter_start(ctl: State<'_, AudioCtl>, device: String, channel: usize) -> Result<(), String> {
    ctl.meter_start(device, channel)
}

#[tauri::command]
fn meter_level(ctl: State<AudioCtl>) -> f32 {
    ctl.meter_level()
}

#[tauri::command]
fn meter_stop(ctl: State<AudioCtl>) {
    ctl.meter_stop()
}

#[tauri::command]
async fn measure_start(ctl: State<'_, AudioCtl>, output: String, input: String, channel: usize, phases: Vec<String>, level: f32, sync: Option<bool>) -> Result<Layout, String> {
    ctl.measure_start(output, input, channel, phases, level, sync.unwrap_or(false))
}

#[tauri::command]
fn measure_status(ctl: State<AudioCtl>) -> TakeStatus {
    ctl.measure_status()
}

/// Raw recording as f32 little-endian bytes; arrives in JS as an ArrayBuffer.
#[tauri::command]
async fn measure_take(ctl: State<'_, AudioCtl>) -> Result<Response, String> {
    Ok(Response::new(ctl.measure_take()))
}

#[tauri::command]
fn measure_stop(ctl: State<AudioCtl>) {
    ctl.measure_stop()
}

/// Keeps a copy of each measurement's numbers, so a run can be looked at later.
#[tauri::command]
async fn save_measurement(app: tauri::AppHandle, json: String) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("measurements");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = dir.join(format!("measure-{stamp}.json"));
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

// ---------- phone as the mic (see phone.rs) ----------
/// Opens the phone's https page on the local network and returns its address and QR code.
/// `fresh`: a new key, so the phone linked before has to scan again.
#[tauri::command]
async fn phone_start(app: tauri::AppHandle, ph: State<'_, phone::Phone>, fresh: Option<bool>) -> Result<phone::Link, String> {
    let dir = phone::cert_dir(app.path().app_data_dir().map_err(|e| e.to_string())?);
    ph.start(&dir, fresh.unwrap_or(false))
}

/// Which network the PC is on (Wi‑Fi name, or wired), to show next to the QR code.
#[tauri::command]
async fn phone_network(ph: State<'_, phone::Phone>) -> Result<phone::Net, String> {
    let Some(ip) = phone::local_ip() else { return Ok(phone::Net::default()) };
    let net = tauri::async_runtime::spawn_blocking(move || phone::network(ip)).await.map_err(|e| e.to_string())?;
    ph.set_net(if net.kind == "wifi" { &net.name } else { "" });
    Ok(net)
}

#[tauri::command]
fn phone_status(ph: State<phone::Phone>) -> phone::Status {
    ph.status()
}

#[tauri::command]
fn phone_level(ph: State<phone::Phone>) -> f32 {
    ph.level()
}

#[tauri::command]
fn phone_record(ph: State<phone::Phone>) -> u64 {
    ph.record()
}

#[tauri::command]
fn phone_end(ph: State<phone::Phone>, id: u64) {
    ph.end(id)
}

#[tauri::command]
fn phone_cancel(ph: State<phone::Phone>) {
    ph.cancel()
}

/// The phone's recording as f32 little-endian bytes; arrives in JS as an ArrayBuffer.
#[tauri::command]
async fn phone_take(ph: State<'_, phone::Phone>) -> Result<Response, String> {
    Ok(Response::new(ph.take()))
}

// ---------- Equalizer APO ----------
#[tauri::command]
async fn eapo_status(device: String) -> eapo::Status {
    eapo::status(&device)
}

/// Switches Equalizer APO on for the speaker. Windows asks for administrator rights once.
#[tauri::command]
async fn eapo_enable(ctl: State<'_, AudioCtl>, device: String, mode: Option<String>) -> Result<eapo::Status, String> {
    ctl.tone_stop();
    ctl.meter_stop();
    ctl.measure_stop();
    eapo::enable(&device, mode.as_deref().unwrap_or("auto"))
}

/// True when Windows lets apps take this output in exclusive mode (that skips the correction).
#[tauri::command]
async fn exclusive_allowed(device: String) -> Option<bool> {
    eapo::exclusive_allowed(&device)
}

/// Turns exclusive mode off for the output. Windows asks for administrator rights once.
#[tauri::command]
async fn exclusive_off(ctl: State<'_, AudioCtl>, device: String) -> Result<Option<bool>, String> {
    ctl.tone_stop();
    ctl.meter_stop();
    ctl.measure_stop();
    eapo::exclusive_off(&device)
}

/// Opens Windows' Sound window, for turning exclusive mode off by hand.
#[tauri::command]
async fn sound_panel() -> Result<(), String> {
    eapo::open_sound_panel()
}

/// Replaces Sound FOH's correction (soundfoh.txt). An empty text means no correction.
#[tauri::command]
async fn eapo_write(text: String) -> Result<(), String> {
    eapo::write_correction(&text)
}

// ---------- speaker profiles (one JSON file in the app's data folder) ----------
fn profiles_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("profiles.json"))
}

#[tauri::command]
async fn profiles_load(app: tauri::AppHandle) -> Result<String, String> {
    Ok(std::fs::read_to_string(profiles_path(&app)?).unwrap_or_else(|_| "null".into()))
}

#[tauri::command]
async fn profiles_save(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let p = profiles_path(&app)?;
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

// ---------- music EQ, my presets and the setup choices (small JSON files in the app's data folder) ----------
fn read_json(app: &tauri::AppHandle, file: &str) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(std::fs::read_to_string(dir.join(file)).unwrap_or_else(|_| "null".into()))
}

fn write_json(app: &tauri::AppHandle, file: &str, json: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let p = dir.join(file);
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[tauri::command]
async fn eq_load(app: tauri::AppHandle) -> Result<String, String> {
    read_json(&app, "eq.json")
}

#[tauri::command]
async fn eq_save(app: tauri::AppHandle, json: String) -> Result<(), String> {
    write_json(&app, "eq.json", json)
}

/// Mic type and model, output and input device names, input channel and output level.
#[tauri::command]
async fn setup_load(app: tauri::AppHandle) -> Result<String, String> {
    read_json(&app, "setup.json")
}

#[tauri::command]
async fn setup_save(app: tauri::AppHandle, json: String) -> Result<(), String> {
    write_json(&app, "setup.json", json)
}

/// One line of start-up timing, added to startup.log in the app's data folder (kept under ~64 KB).
#[tauri::command]
async fn log_startup(app: tauri::AppHandle, line: String) -> Result<(), String> {
    use std::io::Write;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let p = dir.join("startup.log");
    if std::fs::metadata(&p).map_or(false, |m| m.len() > 64 * 1024) {
        let _ = std::fs::remove_file(&p);
    }
    let line: String = line.chars().filter(|c| !c.is_control()).take(400).collect();
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&p).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

// ---------- screen files downloaded after the install (ui/index.html reads them) ----------
/// Returns one file from the app's data folder, ui/. None when there is no such file. Only plain names
/// (letters, digits, . - _ and /) are allowed, so nothing outside that folder can be read.
#[tauri::command]
async fn ui_overlay_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    let plain = |p: &str| !p.is_empty() && p != ".." && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if name.is_empty() || name.len() > 200 || !name.split('/').all(plain) {
        return Err("bad name".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("ui");
    Ok(std::fs::read_to_string(dir.join(&name)).ok())
}

// ---------- restart after Equalizer APO is switched on ----------
// The correction only takes effect after a PC restart. The mark holds the time it was set; the mark is
// cleared once Windows reports a start after that time.
fn restart_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("restart-pending.txt"))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[tauri::command]
async fn restart_mark(app: tauri::AppHandle) -> Result<(), String> {
    std::fs::write(restart_path(&app)?, now_secs().to_string()).map_err(|e| e.to_string())
}

/// True until the PC has restarted since the mark. A restart clears the mark.
#[tauri::command]
async fn restart_pending(app: tauri::AppHandle) -> Result<bool, String> {
    let p = restart_path(&app)?;
    let Ok(s) = std::fs::read_to_string(&p) else { return Ok(false) };
    let set: u64 = s.trim().parse().unwrap_or(0);
    match eapo::boot_unix() {
        Some(boot) if boot > set => {
            let _ = std::fs::remove_file(&p);
            Ok(false)
        }
        _ => Ok(true),
    }
}

/// Restarts the PC in 5 seconds, so the user has a moment to save what they are doing.
#[tauri::command]
fn system_restart() -> Result<(), String> {
    std::process::Command::new("shutdown").args(["/r", "/t", "5"]).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// ---------- X32 / M32 console (OSC over the network) ----------
fn console_backup_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("console-backup.json"))
}

/// Looks for X32 / M32 consoles on the network (and at the addresses given, for a typed-in IP).
#[tauri::command]
async fn console_find(ips: Option<Vec<String>>) -> Result<Vec<console::Found>, String> {
    let ips = ips.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || console::find(&ips, console::PORT, 1200)).await.map_err(|e| e.to_string())?
}

/// Sends a tuning to the console: backs up what it changes first, reads every value back.
#[tauri::command]
async fn console_apply(app: tauri::AppHandle, ip: String, msgs: Vec<console::Msg>) -> Result<(), String> {
    let bk = console_backup_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let c = console::Conn::open(&ip)?;
        console::apply(&c, &ip, &msgs, &bk)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Puts the console back as it was before Sound FOH changed it.
#[tauri::command]
async fn console_restore(app: tauri::AppHandle, ip: String) -> Result<(), String> {
    let bk = console_backup_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let c = console::Conn::open(&ip)?;
        console::restore(&c, &ip, &bk)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The console a backup is kept for, if there is one (the page shows [원래대로] only then).
#[tauri::command]
async fn console_backup(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let bk = console_backup_path(&app)?;
    Ok(std::fs::read_to_string(bk).ok().and_then(|s| serde_json::from_str::<console::Backup>(&s).ok()).map(|b| b.ip))
}

pub fn run() {
    tauri::Builder::default()
        .manage(AudioCtl::new())
        .manage(phone::Phone::new())
        .setup(|app| {
            // The page shows the window itself once it is drawn; this is only a safety net.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(w) = handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_devices,
            tone_start,
            tone_volume,
            tone_stop,
            meter_start,
            meter_level,
            meter_stop,
            measure_start,
            measure_status,
            measure_take,
            measure_stop,
            save_measurement,
            phone_start,
            phone_network,
            phone_status,
            phone_level,
            phone_record,
            phone_end,
            phone_cancel,
            phone_take,
            eapo_status,
            eapo_enable,
            eapo_write,
            exclusive_allowed,
            exclusive_off,
            sound_panel,
            profiles_load,
            profiles_save,
            eq_load,
            eq_save,
            ui_overlay_read,
            setup_load,
            setup_save,
            log_startup,
            restart_mark,
            restart_pending,
            system_restart,
            console_find,
            console_apply,
            console_restore,
            console_backup
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sound FOH");
}
