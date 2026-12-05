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
    let (a, b) = (name_key(a), name_key(b));
    !a.is_empty() && a == b
}
fn name_key(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect()
}

/// The name without the number Windows puts in front of a second device of the same model:
/// "Line (2- Steinberg UR22mkII )" -> "Line (Steinberg UR22mkII )". The device list shows the number,
/// the registry's own name for the endpoint does not.
pub fn without_number(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        let digits = rest.trim_start().chars().take_while(|c| c.is_ascii_digit()).count();
        let lead = rest.len() - rest.trim_start().len();
        if digits > 0 && rest[lead + digits..].starts_with("- ") {
            rest = &rest[lead + digits + 2..];
        }
        match rest.find('(') {
            Some(i) => {
                out.push_str(&rest[..=i]);
                rest = &rest[i + 1..];
            }
            None => {
                out.push_str(rest);
                return out;
            }
        }
    }
}

/// One Windows speaker endpoint as the registry describes it.
#[derive(Clone, Debug, Default)]
pub struct Endpoint {
    pub guid: String,
    /// DEVPKEY_Device_FriendlyName, often empty in the registry
    pub friendly: String,
    /// the connection name, e.g. "Line" or "라인" or "Speakers"
    pub conn: String,
    /// the device name, e.g. "Steinberg UR22mkII "
    pub devn: String,
    /// plugged in and working now
    pub active: bool,
}

/// Picks the endpoint for a speaker name from the device list. First the names that match as they are,
/// then the names that match once Windows' "2- " numbering is left out. Among matches a plugged-in
/// endpoint wins. When two plugged-in endpoints match, they can't be told apart by name, so none is
/// picked rather than correcting the wrong speaker.
pub fn pick_endpoint(all: &[Endpoint], name: &str) -> Option<String> {
    let names = |e: &Endpoint| [e.friendly.clone(), format!("{} ({})", e.conn, e.devn), e.conn.clone()];
    let pick = |same: &dyn Fn(&str) -> bool| -> Option<String> {
        let hits: Vec<&Endpoint> = all.iter().filter(|e| names(e).iter().any(|n| same(n))).collect();
        let active: Vec<&Endpoint> = hits.iter().copied().filter(|e| e.active).collect();
        match active.len() {
            1 => Some(active[0].guid.clone()),
            0 => hits.first().map(|e| e.guid.clone()),
            _ => None,
        }
    };
    if let Some(g) = pick(&|n| same_name(n, name)) {
        return Some(g);
    }
    let want = without_number(name);
    pick(&|n| same_name(&without_number(n), &want))
}

/// The endpoint Windows' own device list gives for a speaker name: `live` is every plugged-in speaker
/// as (friendly name, endpoint GUID). The friendly name is the exact name the device list shows, so this
/// tells two identical speakers apart, which the registry names can't. Only a GUID the registry also
/// has is returned, spelled as the registry spells it; None when the name isn't there exactly once.
pub fn pick_live(live: &[(String, String)], name: &str, all: &[Endpoint]) -> Option<String> {
    let exact: Vec<&String> = live.iter().filter(|(n, _)| n == name).map(|(_, g)| g).collect();
    let hits = if exact.is_empty() { live.iter().filter(|(n, _)| same_name(n, name)).map(|(_, g)| g).collect() } else { exact };
    let [guid] = hits.as_slice() else { return None };
    all.iter().find(|e| e.guid.eq_ignore_ascii_case(guid)).map(|e| e.guid.clone())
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
    /// the same property cpal reads). See pick_endpoint for how names are compared.
    pub fn find_endpoint(name: &str) -> Option<String> {
        let all = endpoints();
        pick_live(&live::active_render_endpoints(), name, &all).or_else(|| pick_endpoint(&all, name))
    }

    mod live {
        use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
        use windows::Win32::Media::Audio::{eRender, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE};
        use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};

        /// Every plugged-in speaker as Windows' own device list gives it: (friendly name, endpoint GUID).
        /// The friendly name is the one cpal shows; the GUID is the endpoint's registry key.
        /// Empty when the list can't be read; the registry names are used then.
        pub fn active_render_endpoints() -> Vec<(String, String)> {
            unsafe {
                let init = CoInitializeEx(None, COINIT_MULTITHREADED);
                let out = list().unwrap_or_default();
                if init.is_ok() {
                    CoUninitialize();
                }
                out
            }
        }
        unsafe fn list() -> windows::core::Result<Vec<(String, String)>> {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let all = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            let mut out = Vec::new();
            for i in 0..all.GetCount()? {
                let Ok(dev) = all.Item(i) else { continue };
                let Ok(pid) = dev.GetId() else { continue };
                let id = pid.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pid.0 as *const _));
                let name = dev.OpenPropertyStore(STGM_READ).and_then(|s| s.GetValue(&PKEY_Device_FriendlyName)).map(|v| v.to_string()).unwrap_or_default();
                // "{0.0.0.00000000}.{guid}" -> "{guid}"
                if let Some((_, guid)) = id.rsplit_once('.') {
                    out.push((name, guid.to_string()));
                }
            }
            Ok(out)
        }
    }
    fn endpoints() -> Vec<Endpoint> {
        let Some(render) = read(RENDER) else { return Vec::new() };
        let mut out = Vec::new();
        for guid in render.enum_keys().flatten() {
            let Ok(dev) = render.open_subkey_with_flags(&guid, KEY_READ | KEY_WOW64_64KEY) else { continue };
            let Ok(props) = dev.open_subkey_with_flags("Properties", KEY_READ | KEY_WOW64_64KEY) else { continue };
            out.push(Endpoint {
                friendly: props.get_value(P_FRIENDLY).unwrap_or_default(),
                conn: props.get_value(P_CONNECTION).unwrap_or_default(),
                devn: props.get_value(P_DEVICE).unwrap_or_default(),
                active: dev.get_value::<u32, _>("DeviceState").map(|s| s & 0xF == 1).unwrap_or(false),
                guid,
            });
        }
        out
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
        endpoints()
            .into_iter()
            .map(|e| format!("[{}] [{} ({})]{} {}", e.friendly, e.conn, e.devn, if e.active { " 연결됨" } else { "" }, e.guid))
            .collect()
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

    fn ep(guid: &str, conn: &str, devn: &str, active: bool) -> Endpoint {
        Endpoint { guid: guid.into(), conn: conn.into(), devn: devn.into(), active, ..Default::default() }
    }
    /// The friend's PC from the error report (2026-12-05): the registry names have no "2- ",
    /// the device list does, and the UR22 has both a "라인" and a "Line" endpoint.
    fn friends_pc(ur22_line_active: bool, ur22_rain_active: bool) -> Vec<Endpoint> {
        vec![
            ep("{03096292}", "NVIDIA Output", "NVIDIA High Definition Audio", false),
            ep("{0caddd87}", "Voicemeeter In 4", "VB-Audio Voicemeeter VAIO", true),
            ep("{1ff62b0e}", "Digital Audio (HDMI)", "High Definition Audio Device", false),
            ep("{42572ba5}", "스피커", "High Definition Audio Device", false),
            ep("{4ae6b6d5}", "Voicemeeter Input", "VB-Audio Voicemeeter VAIO", true),
            ep("{607aa6f8}", "라인", "Steinberg UR22mkII ", ur22_rain_active),
            ep("{7f20f8ae}", "2250", "NVIDIA High Definition Audio", true),
            ep("{9d2d069f}", "2250", "NVIDIA High Definition Audio", false),
            ep("{a8674dc6}", "스피커", "Realtek High Definition Audio", true),
            ep("{c331c4f0}", "Line", "Steinberg UR22mkII ", ur22_line_active),
            ep("{f5075c91}", "30G1P", "NVIDIA High Definition Audio", true),
            ep("{f93bf765}", "Headphones", "High Definition Audio Device", false),
        ]
    }
    #[test]
    fn number_in_front_of_device_is_left_out() {
        assert_eq!(without_number("Line(2- Steinberg UR22mkII )"), "Line(Steinberg UR22mkII )");
        assert_eq!(without_number("Speakers (12- USB Audio Device)"), "Speakers (USB Audio Device)");
        assert_eq!(without_number("2- Speakers"), "Speakers");
        assert_eq!(without_number("USB Out 1/2 (2- BEHRINGER FLOW 8 (Recording))"), "USB Out 1/2 (BEHRINGER FLOW 8 (Recording))");
        // numbers that are part of the name stay
        assert_eq!(without_number("Out 1-2 (MOTU M Series)"), "Out 1-2 (MOTU M Series)");
        assert_eq!(without_number("Out 3-4 (2- MOTU M Series)"), "Out 3-4 (MOTU M Series)");
        assert_eq!(without_number("Speakers (2-channel USB)"), "Speakers (2-channel USB)");
        assert_eq!(without_number("2250 (NVIDIA High Definition Audio)"), "2250 (NVIDIA High Definition Audio)");
    }
    #[test]
    fn friends_ur22_is_found() {
        let pc = friends_pc(true, false);
        // the name in the error report, and the ways Windows may space it
        for name in ["Line(2- Steinberg UR22mkII )", "Line (2- Steinberg UR22mkII )", "Line (Steinberg UR22mkII )", "line (2- steinberg ur22mkii)"] {
            assert_eq!(pick_endpoint(&pc, name).as_deref(), Some("{c331c4f0}"), "{name}");
        }
        // the Korean endpoint is a different one, found by its own name
        let pc = friends_pc(false, true);
        assert_eq!(pick_endpoint(&pc, "라인(2- Steinberg UR22mkII )").as_deref(), Some("{607aa6f8}"));
        assert_eq!(pick_endpoint(&pc, "라인 (Steinberg UR22mkII )").as_deref(), Some("{607aa6f8}"));
        // the English name is never sent to the Korean endpoint
        assert_eq!(pick_endpoint(&pc, "Line(2- Steinberg UR22mkII )").as_deref(), Some("{c331c4f0}"));
    }
    #[test]
    fn other_speakers_still_found() {
        let pc = friends_pc(true, false);
        assert_eq!(pick_endpoint(&pc, "스피커 (Realtek High Definition Audio)").as_deref(), Some("{a8674dc6}"));
        assert_eq!(pick_endpoint(&pc, "스피커 (2- Realtek High Definition Audio)").as_deref(), Some("{a8674dc6}"));
        assert_eq!(pick_endpoint(&pc, "스피커 (High Definition Audio Device)").as_deref(), Some("{42572ba5}"));
        assert_eq!(pick_endpoint(&pc, "Voicemeeter Input (VB-Audio Voicemeeter VAIO)").as_deref(), Some("{4ae6b6d5}"));
        assert_eq!(pick_endpoint(&pc, "Voicemeeter In 4 (VB-Audio Voicemeeter VAIO)").as_deref(), Some("{0caddd87}"));
        assert_eq!(pick_endpoint(&pc, "30G1P (NVIDIA High Definition Audio)").as_deref(), Some("{f5075c91}"));
        // an old, unplugged copy of the same monitor loses to the plugged-in one
        assert_eq!(pick_endpoint(&pc, "2250 (NVIDIA High Definition Audio)").as_deref(), Some("{7f20f8ae}"));
        // no near-miss: a speaker that isn't there is not found
        assert_eq!(pick_endpoint(&pc, "Speakers (Steinberg UR22mkII )"), None);
        assert_eq!(pick_endpoint(&pc, "Line (Steinberg UR44)"), None);
        assert_eq!(pick_endpoint(&pc, ""), None);
    }
    #[test]
    fn exact_name_wins_over_numbered_one() {
        let pc = vec![
            ep("{a}", "Speakers", "USB Audio Device", true),
            ep("{b}", "Speakers", "2- USB Audio Device", true),
        ];
        assert_eq!(pick_endpoint(&pc, "Speakers (USB Audio Device)").as_deref(), Some("{a}"));
        assert_eq!(pick_endpoint(&pc, "Speakers (2- USB Audio Device)").as_deref(), Some("{b}"));
    }
    #[test]
    fn unplugged_copies_and_friendly_names() {
        // the USB port changed: the old endpoint stays in the registry, unplugged
        let pc = vec![ep("{old}", "Line", "Steinberg UR22mkII ", false), ep("{new}", "Line", "Steinberg UR22mkII ", true)];
        assert_eq!(pick_endpoint(&pc, "Line (2- Steinberg UR22mkII )").as_deref(), Some("{new}"));
        let pc = vec![ep("{new}", "Line", "Steinberg UR22mkII ", true), ep("{old}", "Line", "Steinberg UR22mkII ", false)];
        assert_eq!(pick_endpoint(&pc, "Line (2- Steinberg UR22mkII )").as_deref(), Some("{new}"));
        // nothing plugged in: still the endpoint, so a correction can be prepared
        let pc = vec![ep("{old}", "Line", "Steinberg UR22mkII ", false)];
        assert_eq!(pick_endpoint(&pc, "Line(2- Steinberg UR22mkII )").as_deref(), Some("{old}"));
        // a friendly name kept in the registry (MOTU on the user's PC)
        let mut m = ep("{motu}", "Out 1-2", "MOTU M Series", true);
        m.friendly = "Out 1-2 (MOTU M Series)".into();
        let pc = vec![m, ep("{aux}", "내부 AUX 잭", "MOTU M Series", true)];
        assert_eq!(pick_endpoint(&pc, "Out 1-2(MOTU M Series)").as_deref(), Some("{motu}"));
        assert_eq!(pick_endpoint(&pc, "Out 1-2 (2- MOTU M Series)").as_deref(), Some("{motu}"));
        // a speaker the user renamed in Windows' sound settings
        let pc = vec![ep("{r}", "Studio monitors", "Steinberg UR22mkII ", true)];
        assert_eq!(pick_endpoint(&pc, "Studio monitors (2- Steinberg UR22mkII )").as_deref(), Some("{r}"));
    }
    #[test]
    fn two_same_speakers_plugged_in_are_not_guessed() {
        // two identical interfaces plugged in: the registry names are the same, so neither is picked
        let pc = vec![ep("{1}", "Line", "Steinberg UR22mkII ", true), ep("{2}", "Line", "Steinberg UR22mkII ", true)];
        assert_eq!(pick_endpoint(&pc, "Line (2- Steinberg UR22mkII )"), None);
        assert_eq!(pick_endpoint(&pc, "Line (Steinberg UR22mkII )"), None);
    }
    struct R(u64);
    impl R { fn n(&mut self, k: usize) -> usize { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; (self.0 % k as u64) as usize } }
    /// Random PCs: every plugged-in speaker, named as the device list names it, must lead to its own
        /// endpoint, or to none when two identical ones are plugged in. Never to another speaker.
        #[test]
        fn random_pcs() {
        let labels = ["Speakers", "스피커", "Line", "라인", "Headphones", "헤드폰", "Out 1-2", "Out 3-4", "Digital Audio (HDMI)", "Main Out", "2250", "Monitor 1"];
        let models = ["Steinberg UR22mkII ", "Realtek High Definition Audio", "MOTU M Series", "Focusrite USB Audio", "USB Audio Device", "NVIDIA High Definition Audio", "BEHRINGER FLOW 8 (Recording)", "High Definition Audio Device", "2-channel USB", "Audient iD4"];
        let mut r = R(0x9E3779B97F4A7C15);
        let (mut ok, mut amb_none, mut wrong, mut missed, mut cases) = (0, 0, 0, 0, 0);
        for _ in 0..3_000 {
            let n = 2 + r.n(14);
            let mut pc: Vec<Endpoint> = Vec::new();
            let mut shown: Vec<String> = Vec::new();
            for i in 0..n {
                let (l, m) = if i > 0 && r.n(3) == 0 { let j = r.n(i); (pc[j].conn.clone(), pc[j].devn.clone()) } else { (labels[r.n(labels.len())].to_string(), models[r.n(models.len())].to_string()) };
                // a second copy of the same model gets Windows' number in the device list
                let copies = pc.iter().filter(|e| e.devn == m).count();
                let num = if copies > 0 && r.n(2) == 0 { format!("{}- ", copies + 1) } else { String::new() };
                let sp = if r.n(2) == 0 { "" } else { " " };
                let name = format!("{l}{sp}({num}{m})");
                let friendly = match r.n(3) { 0 => name.clone(), _ => String::new() };
                pc.push(Endpoint { guid: format!("{{{i}}}"), friendly, conn: l, devn: m, active: r.n(4) != 0 });
                shown.push(name);
            }
            for (i, e) in pc.iter().enumerate() {
                if !e.active { continue; }   // the device list only shows plugged-in speakers
                cases += 1;
                let got = pick_endpoint(&pc, &shown[i]);
                let key = |s: &str| without_number(s).chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect::<String>();
                let twins = pc.iter().enumerate().any(|(j, o)| j != i && o.active && key(&format!("{} ({})", o.conn, o.devn)) == key(&format!("{} ({})", e.conn, e.devn)));
                match got {
                    Some(g) if g == e.guid => ok += 1,
                    Some(_) => wrong += 1,
                    None if twins => amb_none += 1,
                    None => missed += 1,
                }
            }
        }
        // println!("cases {cases}: found {ok}, two identical plugged in (not guessed) {amb_none}, WRONG speaker {wrong}, missed {missed}");
        assert_eq!(wrong, 0);
        assert_eq!(missed, 0);
    }

    #[test]
    fn windows_list_tells_identical_speakers_apart() {
        let reg = vec![ep("{aaa-1}", "Line", "Steinberg UR22mkII ", true), ep("{bbb-2}", "Line", "Steinberg UR22mkII ", true)];
        let live = vec![
            ("Line (Steinberg UR22mkII )".to_string(), "{AAA-1}".to_string()),
            ("Line (2- Steinberg UR22mkII )".to_string(), "{bbb-2}".to_string()),
        ];
        assert_eq!(pick_live(&live, "Line (Steinberg UR22mkII )", &reg).as_deref(), Some("{aaa-1}"));
        assert_eq!(pick_live(&live, "Line (2- Steinberg UR22mkII )", &reg).as_deref(), Some("{bbb-2}"));
        assert_eq!(pick_live(&live, "Line(2- Steinberg UR22mkII )", &reg).as_deref(), Some("{bbb-2}"));
        // not in Windows' list, or the list couldn't be read: left to the registry names
        assert_eq!(pick_live(&live, "Speakers (Realtek(R) Audio)", &reg), None);
        assert_eq!(pick_live(&[], "Line (Steinberg UR22mkII )", &reg), None);
        // a GUID the registry doesn't have is never returned
        let live = vec![("Line (Steinberg UR22mkII )".to_string(), "{zzz}".to_string())];
        assert_eq!(pick_live(&live, "Line (Steinberg UR22mkII )", &reg), None);
        // the same name twice in Windows' list: not guessed
        let live = vec![("X (Y)".to_string(), "{aaa-1}".to_string()), ("X (Y)".to_string(), "{bbb-2}".to_string())];
        assert_eq!(pick_live(&live, "X (Y)", &reg), None);
    }
}
