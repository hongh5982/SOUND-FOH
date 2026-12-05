//! Equalizer APO connection: find the Windows audio endpoint behind a speaker, switch Equalizer APO on
//! for it, and write Sound FOH's own correction file.
//!
//! The registry layout follows Equalizer APO's Device Selector (GPL-2.0), so its own tools still see a
//! device that Sound FOH switched on, and can switch it off again.

use serde::Serialize;

pub const SOUNDFOH_FILE: &str = "soundfoh.txt";
pub const INCLUDE_LINE: &str = "Include: soundfoh.txt";

#[derive(Serialize, Clone, Debug, Default)]
pub struct Status {
    /// Equalizer APO is installed on this PC.
    pub installed: bool,
    /// The Windows endpoint for the chosen speaker was found.
    pub found: bool,
    /// Equalizer APO is switched on for that endpoint.
    pub enabled: bool,
    pub guid: Option<String>,
    pub config_dir: Option<String>,
    /// When the speaker isn't found: every Windows speaker name the app looked at, for the error message.
    pub names: Vec<String>,
    /// How Equalizer APO is attached to the device: "lfxgfx", "sfxmfx" or "sfxefx".
    pub mode: Option<String>,
    /// Windows' "audio enhancements" switch is off for the device, which stops Equalizer APO.
    pub enh_off: bool,
    /// macOS: Sound FOH's own correction engine instead of Equalizer APO (no restart, no connection modes).
    pub mac: bool,
    /// macOS: the engine is correcting the sound right now (the Mac plays through this speaker).
    pub active: bool,
    /// macOS: why the engine could not open the speaker, when it couldn't.
    pub error: Option<String>,
}

pub const PRE: &str = "{EACD2258-FCAC-4FF4-B36D-419E924A6D79}";
pub const POST: &str = "{EC1CC9CE-FAED-4822-828A-82A81A6F018F}";
/// The ways Equalizer APO can be attached to a device, in the order Sound FOH tries them.
pub const MODES: [&str; 3] = ["sfxefx", "sfxmfx", "lfxgfx"];

/// Which way Equalizer APO is attached, from the device's LFX, GFX, SFX, MFX, EFX values
/// (the same rule as Equalizer APO's Device Selector).
pub fn mode_of(v: &[String]) -> Option<&'static str> {
    let is = |i: usize, g: &str| v.get(i).map_or(false, |s| s.eq_ignore_ascii_case(g));
    if is(0, PRE) || is(1, POST) {
        Some("lfxgfx")
    } else if is(2, PRE) && is(3, POST) {
        Some("sfxmfx")
    } else if is(2, PRE) || is(4, POST) {
        Some("sfxefx")
    } else {
        None
    }
}

/// "3|Speakers (Realtek Audio)" -> "Speakers (Realtek Audio)"
pub fn device_name(id: &str) -> &str {
    id.split_once('|').map(|(_, n)| n).unwrap_or(id)
}

/// Two speaker names mean the same device. Windows writes "Out 1-2 (MOTU M Series)" in one place and
/// "Out 1-2(MOTU M Series)" in another, so spaces and letter case are ignored.
pub fn same_name(a: &str, b: &str) -> bool {
    let key = |s: &str| s.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect::<String>();
    let (a, b) = (key(a), key(b));
    !a.is_empty() && a == b
}

/// Adds the Include line to an Equalizer APO config.txt, keeping everything else.
pub fn with_include(config: &str) -> Option<String> {
    let has = config.lines().any(|l| l.trim().eq_ignore_ascii_case(INCLUDE_LINE));
    if has {
        return None;
    }
    let mut s = config.to_string();
    if !s.is_empty() && !s.ends_with('\n') {
        s.push_str("\r\n");
    }
    s.push_str(INCLUDE_LINE);
    s.push_str("\r\n");
    Some(s)
}

#[cfg(windows)]
pub use win::*;
#[cfg(target_os = "macos")]
pub use crate::mac_eq::{enable, helper_main, status, write_correction};

#[cfg(not(any(windows, target_os = "macos")))]
pub fn status(_device: &str) -> Status {
    Status::default()
}
#[cfg(not(any(windows, target_os = "macos")))]
pub fn enable(_device: &str, _mode: &str) -> Result<Status, String> {
    Err("Windows에서만 쓸 수 있어요".into())
}
#[cfg(not(windows))]
pub fn exclusive_allowed(_device: &str) -> Option<bool> {
    None
}
#[cfg(not(windows))]
pub fn exclusive_off(_device: &str) -> Result<Option<bool>, String> {
    Err("Windows에서만 쓸 수 있어요".into())
}
#[cfg(not(windows))]
pub fn open_sound_panel() -> Result<(), String> {
    Err("Windows에서만 쓸 수 있어요".into())
}
#[cfg(not(any(windows, target_os = "macos")))]
pub fn write_correction(_text: &str) -> Result<(), String> {
    Err("Windows에서만 쓸 수 있어요".into())
}
#[cfg(not(any(windows, target_os = "macos")))]
pub fn helper_main() -> Option<i32> {
    None
}
#[cfg(not(windows))]
pub fn boot_unix() -> Option<u64> {
    None
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Command;
    use winreg::enums::*;
    use winreg::RegKey;

    const FX: &str = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d}";
    const MODE: &str = "{d3993a3f-99c2-4402-b5ec-a92a0367664b}";
    const DEFAULT_MODE: &str = "{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}";
    const FX_TITLE: &str = "{b725f130-47ef-101a-a5f1-02608c9eebac},10";
    const DISABLE_ENH: &str = "{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5";
    // "Allow applications to take exclusive control": 1 on, 0 off
    const P_EXCLUSIVE: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},3";
    const P_CONNECTION: &str = "{a45c254e-df1c-4efd-8020-67d146a850e0},2";
    const P_DEVICE: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},6";
    const P_COMBINED: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},41";
    // DEVPKEY_Device_FriendlyName: the name cpal (and so the device list) shows
    const P_FRIENDLY: &str = "{a45c254e-df1c-4efd-8020-67d146a850e0},14";
    const RENDER: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render";
    const APP: &str = r"SOFTWARE\EqualizerAPO";
    const NOKEY: &str = "!KEY";
    const NOVALUE: &str = "!VALUE";
    const NO_WINDOW: u32 = 0x0800_0000;

    fn hklm() -> RegKey {
        RegKey::predef(HKEY_LOCAL_MACHINE)
    }
    fn read(path: &str) -> Option<RegKey> {
        hklm().open_subkey_with_flags(path, KEY_READ | KEY_WOW64_64KEY).ok()
    }
    fn fx_name(i: u32) -> String {
        format!("{FX},{i}")
    }

    fn install_dir() -> Option<PathBuf> {
        let k = read(APP)?;
        let p: String = k.get_value("InstallPath").ok()?;
        Some(PathBuf::from(p))
    }
    pub fn config_dir() -> Option<PathBuf> {
        let k = read(APP)?;
        if let Ok(p) = k.get_value::<String, _>("ConfigPath") {
            let p = PathBuf::from(p);
            if p.is_dir() {
                return Some(p);
            }
        }
        let p = install_dir()?.join("config");
        p.is_dir().then_some(p)
    }

    /// Finds the render endpoint for a speaker name as the device list shows it (Windows' friendly name,
    /// the same property cpal reads). Names are compared ignoring case and all spaces.
    pub fn find_endpoint(name: &str) -> Option<String> {
        let render = read(RENDER)?;
        let mut best: Option<(String, bool)> = None;
        for guid in render.enum_keys().flatten() {
            let Ok(dev) = render.open_subkey_with_flags(&guid, KEY_READ | KEY_WOW64_64KEY) else { continue };
            let Ok(props) = dev.open_subkey_with_flags("Properties", KEY_READ | KEY_WOW64_64KEY) else { continue };
            let conn: String = props.get_value(P_CONNECTION).unwrap_or_default();
            let devn: String = props.get_value(P_DEVICE).unwrap_or_default();
            let friendly: String = props.get_value(P_FRIENDLY).unwrap_or_default();
            let names = [friendly, format!("{conn} ({devn})"), conn];
            if !names.iter().any(|n| same_name(n, name)) {
                continue;
            }
            let active = dev.get_value::<u32, _>("DeviceState").map(|s| s & 0xF == 1).unwrap_or(false);
            if best.as_ref().map_or(true, |(_, a)| !a && active) {
                best = Some((guid, active));
            }
        }
        best.map(|(g, _)| g)
    }

    /// "Allow applications to take exclusive control" for the output. True means an app can take the
    /// device in exclusive mode, which skips Equalizer APO. None when the endpoint is not found.
    /// Windows writes the value only once the box has been changed; with no value it is allowed.
    pub fn exclusive_allowed(device: &str) -> Option<bool> {
        let guid = find_endpoint(device_name(device))?;
        let props = read(&format!(r"{RENDER}\{guid}\Properties"))?;
        let Ok(raw) = props.get_raw_value(P_EXCLUSIVE) else { return Some(true) };
        Some(raw.bytes.iter().any(|b| *b != 0))
    }

    fn fx_values(guid: &str) -> Option<Vec<String>> {
        let fx = read(&format!(r"{RENDER}\{guid}\FxProperties"))?;
        Some([1, 2, 5, 6, 7].iter().map(|i| fx.get_value::<String, _>(fx_name(*i)).unwrap_or_else(|_| NOVALUE.into())).collect())
    }
    fn is_enabled(guid: &str) -> bool {
        fx_values(guid).map_or(false, |v| v.iter().any(|s| s.eq_ignore_ascii_case(PRE) || s.eq_ignore_ascii_case(POST)))
    }

    /// Every render endpoint's names (friendly name, connection + device, GUID), used only in the
    /// "not found" message so the mismatch can be seen.
    fn render_names() -> Vec<String> {
        let Some(render) = read(RENDER) else { return Vec::new() };
        let mut out = Vec::new();
        for guid in render.enum_keys().flatten() {
            let Ok(dev) = render.open_subkey_with_flags(&guid, KEY_READ | KEY_WOW64_64KEY) else { continue };
            let Ok(props) = dev.open_subkey_with_flags("Properties", KEY_READ | KEY_WOW64_64KEY) else { continue };
            let conn: String = props.get_value(P_CONNECTION).unwrap_or_default();
            let devn: String = props.get_value(P_DEVICE).unwrap_or_default();
            let friendly: String = props.get_value(P_FRIENDLY).unwrap_or_default();
            out.push(format!("[{friendly}] [{conn} ({devn})] {guid}"));
        }
        out
    }

    pub fn status(device: &str) -> Status {
        let installed = install_dir().map_or(false, |d| d.join("EqualizerAPO.dll").is_file());
        let guid = find_endpoint(device_name(device));
        let names = if guid.is_none() { render_names() } else { Vec::new() };
        let vals = guid.as_deref().and_then(fx_values);
        let enh_off = guid.as_deref().and_then(|g| read(&format!(r"{RENDER}\{g}\FxProperties"))).map_or(false, |k| k.get_value::<u32, _>(DISABLE_ENH).map_or(false, |v| v != 0));
        Status {
            installed,
            found: guid.is_some(),
            enabled: guid.as_deref().map_or(false, is_enabled),
            config_dir: config_dir().map(|p| p.to_string_lossy().into_owned()),
            guid,
            names,
            mode: vals.as_deref().and_then(mode_of).map(String::from),
            enh_off,
            ..Default::default()
        }
    }

    /// Writes the correction into soundfoh.txt. Equalizer APO notices the change and applies it at once.
    pub fn write_correction(text: &str) -> Result<(), String> {
        let dir = config_dir().ok_or("Equalizer APO 설정 폴더를 찾을 수 없어요")?;
        let cfg = dir.join("config.txt");
        let cur = std::fs::read_to_string(&cfg).unwrap_or_default();
        if let Some(next) = with_include(&cur) {
            std::fs::write(&cfg, next).map_err(|e| format!("denied: {e}"))?;
        }
        std::fs::write(dir.join(SOUNDFOH_FILE), text).map_err(|e| format!("denied: {e}"))
    }

    // ---------- switching a device on (runs elevated, in a second copy of the app) ----------

    /// Asks Windows for administrator rights once and switches Equalizer APO on for the speaker.
    /// `mode` is "auto" (keep what is there, or pick one for the driver) or one of [`MODES`].
    pub fn enable(device: &str, mode: &str) -> Result<Status, String> {
        if mode != "auto" && !MODES.contains(&mode) {
            return Err("bad mode".into());
        }
        let st = status(device);
        if !st.installed {
            return Err("Equalizer APO가 설치돼 있지 않아요".into());
        }
        let guid = st.guid.clone().ok_or("이 스피커를 Windows 오디오 장치에서 찾지 못했어요")?;
        let result = std::env::temp_dir().join(format!("soundfoh-helper-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&result);
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = format!("--eapo-helper enable {guid} \"{}\" {mode}", result.display());
        let code = run_elevated(&exe.to_string_lossy(), &args)?;
        let msg = std::fs::read_to_string(&result).unwrap_or_default();
        let _ = std::fs::remove_file(&result);
        if code != 0 {
            return Err(if msg.is_empty() { format!("설정을 바꾸지 못했어요 (코드 {code})") } else { msg });
        }
        Ok(status(device))
    }

    /// Turns "Allow applications to take exclusive control" off for the speaker (asks Windows for
    /// administrator rights once), then reads the setting again.
    pub fn exclusive_off(device: &str) -> Result<Option<bool>, String> {
        let guid = find_endpoint(device_name(device)).ok_or("이 스피커를 Windows 오디오 장치에서 찾지 못했어요")?;
        let result = std::env::temp_dir().join(format!("soundfoh-helper-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&result);
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = format!("--eapo-helper exclusive-off {guid} \"{}\"", result.display());
        let code = run_elevated(&exe.to_string_lossy(), &args)?;
        let msg = std::fs::read_to_string(&result).unwrap_or_default();
        let _ = std::fs::remove_file(&result);
        if code != 0 {
            return Err(if msg.is_empty() { format!("설정을 바꾸지 못했어요 (코드 {code})") } else { msg });
        }
        Ok(exclusive_allowed(device))
    }

    /// Opens Windows' Sound window on the playback tab.
    pub fn open_sound_panel() -> Result<(), String> {
        Command::new("control.exe").args(["mmsys.cpl,,0"]).spawn().map(|_| ()).map_err(|e| e.to_string())
    }

    fn run_elevated(exe: &str, args: &str) -> Result<u32, String> {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
        let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (verb, file, params) = (w("runas"), w(exe), w(args));
        unsafe {
            let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
            info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
            info.lpVerb = verb.as_ptr();
            info.lpFile = file.as_ptr();
            info.lpParameters = params.as_ptr();
            info.nShow = 0; // SW_HIDE
            if ShellExecuteExW(&mut info) == 0 {
                return Err(if GetLastError() == ERROR_CANCELLED { "cancelled".into() } else { format!("관리자 권한으로 실행하지 못했어요 ({})", GetLastError()) });
            }
            if info.hProcess.is_null() {
                return Err("관리자 권한으로 실행하지 못했어요".into());
            }
            let waited = WaitForSingleObject(info.hProcess, 120_000);
            let mut code = 1u32;
            GetExitCodeProcess(info.hProcess, &mut code);
            CloseHandle(info.hProcess);
            if waited != WAIT_OBJECT_0 {
                return Err("설정이 너무 오래 걸려요".into());
            }
            Ok(code)
        }
    }

    /// When this PC last started, in seconds since 1970: now minus the time since start.
    pub fn boot_unix() -> Option<u64> {
        let up = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() } / 1000;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
        now.checked_sub(up)
    }

    /// Entry for the elevated copy: `--eapo-helper enable <guid> <result file> [mode]`.
    pub fn helper_main() -> Option<i32> {
        let args: Vec<String> = std::env::args().collect();
        if args.get(1).map(String::as_str) != Some("--eapo-helper") {
            return None;
        }
        let out = args.get(4).cloned();
        let mode = args.get(5).map(String::as_str).unwrap_or("auto");
        let r = match (args.get(2).map(String::as_str), args.get(3)) {
            (Some("enable"), Some(guid)) => helper_enable(guid, mode),
            (Some("exclusive-off"), Some(guid)) => helper_exclusive_off(guid),
            _ => Err("bad arguments".into()),
        };
        if let (Err(e), Some(p)) = (&r, &out) {
            let _ = std::fs::write(p, e);
        }
        Some(if r.is_ok() { 0 } else { 2 })
    }

    fn helper_enable(guid: &str, mode: &str) -> Result<(), String> {
        if !guid.starts_with('{') || guid.contains('\\') {
            return Err("bad device".into());
        }
        check_registration()?;
        let want = Mode::parse(mode);
        if mode != "auto" && want.is_none() {
            return Err("bad mode".into());
        }
        let now = fx_values(guid).as_deref().and_then(mode_of).and_then(Mode::parse);
        match (now, want) {
            (None, _) => {
                if is_enabled(guid) {
                    uninstall(guid)?; // attached in a way Sound FOH doesn't know: start clean
                }
                install(guid, want)?
            }
            (Some(a), Some(b)) if a != b => {
                // attached another way that didn't work: put the driver's own values back, then attach again
                uninstall(guid)?;
                install(guid, want)?;
            }
            _ => {}
        }
        // Equalizer APO only runs when Windows' audio enhancements are on for the device
        let fx = open_fx(guid)?;
        let _ = fx.delete_value(DISABLE_ENH);
        prepare_config()?;
        restart_audio();
        Ok(())
    }

    fn helper_exclusive_off(guid: &str) -> Result<(), String> {
        if !guid.starts_with('{') || guid.contains('\\') {
            return Err("bad device".into());
        }
        let path = format!(r"{RENDER}\{guid}\Properties");
        let flags = KEY_ALL_ACCESS | KEY_WOW64_64KEY;
        let props = match hklm().open_subkey_with_flags(&path, flags) {
            Ok(k) => k,
            Err(_) => {
                take_ownership(&path);
                make_writable(&path);
                hklm().open_subkey_with_flags(&path, flags).map_err(|e| format!("장치 설정을 바꿀 수 없어요: {e}"))?
            }
        };
        props.set_value(P_EXCLUSIVE, &0u32).map_err(|e| format!("장치 설정을 바꿀 수 없어요: {e}"))?;
        // Windows reads the setting when the audio service starts
        restart_audio();
        Ok(())
    }

    fn run_quiet(cmd: &str, args: &[&str]) -> bool {
        Command::new(cmd).args(args).creation_flags(NO_WINDOW).status().map_or(false, |s| s.success())
    }

    fn check_registration() -> Result<(), String> {
        let cr = RegKey::predef(HKEY_CLASSES_ROOT);
        let ok = [PRE, POST].iter().all(|g| cr.open_subkey(format!(r"CLSID\{g}")).is_ok() && cr.open_subkey(format!(r"AudioEngine\AudioProcessingObjects\{g}")).is_ok());
        if ok {
            return Ok(());
        }
        let dll = install_dir().ok_or("Equalizer APO가 설치돼 있지 않아요")?.join("EqualizerAPO.dll");
        run_quiet("regsvr32.exe", &["/s", &dll.to_string_lossy()]);
        Ok(())
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Mode {
        LfxGfx,
        SfxMfx,
        SfxEfx,
    }
    impl Mode {
        fn parse(s: &str) -> Option<Mode> {
            match s {
                "lfxgfx" => Some(Mode::LfxGfx),
                "sfxmfx" => Some(Mode::SfxMfx),
                "sfxefx" => Some(Mode::SfxEfx),
                _ => None,
            }
        }
    }

    /// Opens the device's FxProperties for writing; some PCs need the key's owner and rights changed first.
    fn open_fx(guid: &str) -> Result<RegKey, String> {
        let dev_path = format!(r"{RENDER}\{guid}");
        let fx_path = format!(r"{dev_path}\FxProperties");
        let flags = KEY_ALL_ACCESS | KEY_WOW64_64KEY;
        match hklm().create_subkey_with_flags(&fx_path, flags) {
            Ok((k, _)) => Ok(k),
            Err(_) => {
                take_ownership(&dev_path);
                make_writable(&dev_path);
                take_ownership(&fx_path);
                make_writable(&fx_path);
                hklm().create_subkey_with_flags(&fx_path, flags).map(|(k, _)| k).map_err(|e| format!("장치 설정을 바꿀 수 없어요: {e}"))
            }
        }
    }

    /// Puts back the driver's own values that Equalizer APO's backup holds (Device Selector's uninstall).
    fn uninstall(guid: &str) -> Result<(), String> {
        let names: Vec<String> = [1, 2, 5, 6, 7].iter().map(|i| fx_name(*i)).collect();
        let child_path = format!(r"{APP}\Child APOs\{guid}");
        let backup: Option<Vec<String>> = read(&child_path).map(|k| names.iter().map(|n| k.get_value::<String, _>(n).unwrap_or_default()).collect());
        let fx = open_fx(guid)?;
        match backup {
            Some(b) if b.first().map(String::as_str) == Some(NOKEY) => {
                // the device had no FxProperties at all: clear it out
                drop(fx);
                let dev = hklm().open_subkey_with_flags(format!(r"{RENDER}\{guid}"), KEY_ALL_ACCESS | KEY_WOW64_64KEY);
                let gone = dev.map_or(false, |d| d.delete_subkey_all("FxProperties").is_ok());
                if !gone {
                    let fx = open_fx(guid)?;
                    for n in &names {
                        let _ = fx.delete_value(n);
                    }
                }
            }
            Some(b) => {
                for (n, v) in names.iter().zip(&b) {
                    if v == NOVALUE {
                        let _ = fx.delete_value(n);
                    } else if !v.is_empty() {
                        fx.set_value(n, v).map_err(|e| e.to_string())?;
                    }
                }
            }
            None => {
                // no backup: only take Equalizer APO's own values away
                for n in &names {
                    let v: String = fx.get_value(n).unwrap_or_default();
                    if v.eq_ignore_ascii_case(PRE) || v.eq_ignore_ascii_case(POST) {
                        let _ = fx.delete_value(n);
                    }
                }
            }
        }
        let _ = hklm().delete_subkey_with_flags(&child_path, KEY_WOW64_64KEY);
        Ok(())
    }

    fn install(guid: &str, forced: Option<Mode>) -> Result<(), String> {
        let dev_path = format!(r"{RENDER}\{guid}");
        let fx_path = format!(r"{dev_path}\FxProperties");
        let names: Vec<String> = [1, 2, 5, 6, 7].iter().map(|i| fx_name(*i)).collect();
        let existing = read(&fx_path);
        let orig: Vec<String> = match &existing {
            None => vec![NOKEY.to_string(); 5],
            Some(k) => names.iter().map(|n| k.get_value::<String, _>(n).unwrap_or_else(|_| NOVALUE.into())).collect(),
        };
        let real = |s: &String| s != NOKEY && s != NOVALUE && !s.is_empty();
        let multi = existing.as_ref().map_or(false, |k| [13, 14, 15].iter().any(|i| k.get_raw_value(fx_name(*i)).is_ok()));
        let combined = read(&format!(r"{dev_path}\Properties")).map_or(false, |p| p.get_raw_value(P_COMBINED).is_ok());
        let mode = if let Some(m) = forced {
            m
        } else if (real(&orig[0]) || real(&orig[1])) && !orig[2..].iter().any(real) && !multi {
            Mode::LfxGfx
        } else if combined {
            Mode::SfxMfx
        } else {
            Mode::SfxEfx
        };

        // remember what the driver had, where Equalizer APO keeps it
        let flags = KEY_ALL_ACCESS | KEY_WOW64_64KEY;
        let (child, _) = hklm()
            .create_subkey_with_flags(format!(r"{APP}\Child APOs\{guid}"), flags)
            .map_err(|e| format!("Equalizer APO 설정을 쓸 수 없어요: {e}"))?;
        for (n, v) in names.iter().zip(&orig) {
            child.set_value(n, v).map_err(|e| e.to_string())?;
        }
        let chain = |s: &String| if real(s) { s.clone() } else { String::new() };
        let (pre_child, post_child) = match mode {
            Mode::LfxGfx => (chain(&orig[0]), chain(&orig[1])),
            Mode::SfxMfx => (chain(&orig[2]), chain(&orig[3])),
            Mode::SfxEfx => (chain(&orig[2]), chain(&orig[4])),
        };
        child.set_value("PreMixChild", &pre_child).map_err(|e| e.to_string())?;
        child.set_value("PostMixChild", &post_child).map_err(|e| e.to_string())?;
        child.set_value("AllowSilentBufferModification", &"false").map_err(|e| e.to_string())?;
        let _ = child.delete_value("DisableAutomaticAdjustment");
        child.set_value("Version", &"2").map_err(|e| e.to_string())?;

        let fx = open_fx(guid)?;
        if existing.is_none() {
            fx.set_value(FX_TITLE, &"Equalizer APO").map_err(|e| e.to_string())?;
        }
        let set = |n: &String, v: &str| fx.set_value(n, &v.to_string()).map_err(|e| e.to_string());
        let set_mode = |i: u32| -> Result<(), String> {
            let n = format!("{MODE},{i}");
            if fx.get_raw_value(&n).is_err() {
                fx.set_value(&n, &vec![DEFAULT_MODE.to_string()]).map_err(|e| e.to_string())?;
            }
            Ok(())
        };
        match mode {
            Mode::LfxGfx => {
                set(&names[0], PRE)?;
                set(&names[1], POST)?;
                for n in &names[2..] {
                    let _ = fx.delete_value(n);
                }
            }
            Mode::SfxMfx => {
                let _ = fx.delete_value(&names[0]);
                let _ = fx.delete_value(&names[1]);
                set(&names[2], PRE)?;
                set_mode(5)?;
                set(&names[3], POST)?;
                set_mode(6)?;
            }
            Mode::SfxEfx => {
                let _ = fx.delete_value(&names[0]);
                let _ = fx.delete_value(&names[1]);
                set(&names[2], PRE)?;
                set_mode(5)?;
                set(&names[4], POST)?;
                set_mode(7)?;
            }
        }
        let _ = fx.delete_value(DISABLE_ENH); // audio enhancements must be on for Equalizer APO to run
        Ok(())
    }

    /// Lets normal users write the config folder, so the app can change the correction without asking again.
    fn prepare_config() -> Result<(), String> {
        let dir = config_dir().ok_or("Equalizer APO 설정 폴더를 찾을 수 없어요")?;
        run_quiet("icacls", &[&dir.to_string_lossy(), "/grant", "*S-1-5-32-545:(OI)(CI)M", "/T", "/C", "/Q"]);
        let sf = dir.join(SOUNDFOH_FILE);
        if !sf.exists() {
            std::fs::write(&sf, "# Sound FOH\r\n").map_err(|e| e.to_string())?;
        }
        let cfg = dir.join("config.txt");
        let cur = std::fs::read_to_string(&cfg).unwrap_or_default();
        if let Some(next) = with_include(&cur) {
            std::fs::write(&cfg, next).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Restarting the Windows audio service loads Equalizer APO on the device without a reboot.
    fn restart_audio() {
        run_quiet("net", &["stop", "audiosrv", "/y"]);
        run_quiet("net", &["start", "audiosrv"]);
    }

    // ---------- registry permissions (only when FxProperties can't be created) ----------
    fn reg_object(path: &str) -> Vec<u16> {
        format!(r"MACHINE\{path}").encode_utf16().chain(Some(0)).collect()
    }
    fn admins_sid() -> Vec<u8> {
        use windows_sys::Win32::Security::{CreateWellKnownSid, WinBuiltinAdministratorsSid};
        let mut buf = vec![0u8; 68];
        let mut len = buf.len() as u32;
        unsafe {
            CreateWellKnownSid(WinBuiltinAdministratorsSid, std::ptr::null_mut(), buf.as_mut_ptr() as _, &mut len);
        }
        buf
    }
    fn take_ownership(path: &str) {
        use windows_sys::Win32::Foundation::{CloseHandle, LUID};
        use windows_sys::Win32::Security::Authorization::{SetNamedSecurityInfoW, SE_REGISTRY_KEY};
        use windows_sys::Win32::Security::{
            AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, OWNER_SECURITY_INFORMATION, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
            TOKEN_QUERY,
        };
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        let name: Vec<u16> = "SeTakeOwnershipPrivilege".encode_utf16().chain(Some(0)).collect();
        let mut obj = reg_object(path);
        let mut sid = admins_sid();
        unsafe {
            let mut token = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token) == 0 {
                return;
            }
            let mut luid: LUID = std::mem::zeroed();
            LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut luid);
            let mut tp = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }] };
            AdjustTokenPrivileges(token, 0, &tp, 0, std::ptr::null_mut(), std::ptr::null_mut());
            SetNamedSecurityInfoW(obj.as_mut_ptr(), SE_REGISTRY_KEY, OWNER_SECURITY_INFORMATION, sid.as_mut_ptr() as _, std::ptr::null_mut(), std::ptr::null(), std::ptr::null());
            tp.Privileges[0].Attributes = 0;
            AdjustTokenPrivileges(token, 0, &tp, 0, std::ptr::null_mut(), std::ptr::null_mut());
            CloseHandle(token);
        }
    }
    fn make_writable(path: &str) {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Authorization::{
            GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SET_ACCESS, SE_REGISTRY_KEY, TRUSTEE_IS_GROUP, TRUSTEE_IS_SID, TRUSTEE_W,
        };
        use windows_sys::Win32::Security::{ACL, DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT};
        use windows_sys::Win32::System::Registry::KEY_ALL_ACCESS as ALL;
        let mut obj = reg_object(path);
        let mut sid = admins_sid();
        unsafe {
            let mut old: *mut ACL = std::ptr::null_mut();
            let mut sd = std::ptr::null_mut();
            if GetNamedSecurityInfoW(obj.as_ptr(), SE_REGISTRY_KEY, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), &mut old, std::ptr::null_mut(), &mut sd) != 0 {
                return;
            }
            let ea = EXPLICIT_ACCESS_W {
                grfAccessPermissions: ALL,
                grfAccessMode: SET_ACCESS,
                grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: std::ptr::null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_GROUP,
                    ptstrName: sid.as_mut_ptr() as _,
                },
            };
            let mut acl: *mut ACL = std::ptr::null_mut();
            if SetEntriesInAclW(1, &ea, old, &mut acl) == 0 {
                SetNamedSecurityInfoW(obj.as_mut_ptr(), SE_REGISTRY_KEY, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), acl, std::ptr::null());
                LocalFree(acl as _);
            }
            LocalFree(sd as _);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn include_is_added_once() {
        assert_eq!(with_include("Preamp: -6 dB").unwrap(), "Preamp: -6 dB\r\nInclude: soundfoh.txt\r\n");
        assert_eq!(with_include(""), Some("Include: soundfoh.txt\r\n".into()));
        assert_eq!(with_include("a\r\n  include: SOUNDFOH.txt \r\n"), None);
        assert_eq!(device_name("2|Speakers (USB)"), "Speakers (USB)");
    }
    #[test]
    fn mode_is_read_like_device_selector() {
        let v = |a: [&str; 5]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(mode_of(&v([PRE, POST, "!VALUE", "!VALUE", "!VALUE"])), Some("lfxgfx"));
        assert_eq!(mode_of(&v(["!VALUE", "!VALUE", PRE, POST, "!VALUE"])), Some("sfxmfx"));
        assert_eq!(mode_of(&v(["!VALUE", "!VALUE", PRE, "{x}", POST])), Some("sfxefx"));
        assert_eq!(mode_of(&v(["!VALUE", "!VALUE", &PRE.to_lowercase(), "!VALUE", "!VALUE"])), Some("sfxefx"));
        assert_eq!(mode_of(&v(["{a}", "{b}", "{c}", "{d}", "{e}"])), None);
    }
    #[test]
    fn names_match_without_spaces() {
        assert!(same_name("Out 1-2(MOTU M Series)", "Out 1-2 (MOTU M Series)"));
        assert!(same_name(" out 1-2 (motu m series) ", "Out 1-2 (MOTU M Series)"));
        assert!(!same_name("내부 AUX 잭 (MOTU M Series)", "Out 1-2 (MOTU M Series)"));
        assert!(!same_name("USB Out 1/2 (BEHRINGER FLOW 8 (Recording))", "Out 1-2 (MOTU M Series)"));
        assert!(!same_name("", ""));
    }
}
