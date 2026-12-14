//! macOS correction engine: what Equalizer APO does on Windows.
//!
//! A second copy of the app runs in the background (`--eq-engine`, started by launchd at login). It takes the
//! sound every app sends to the chosen speaker through a Core Audio process tap (macOS 14.2+), runs it through
//! the correction in `soundfoh.txt` (the same text Equalizer APO reads on Windows) and plays it on that speaker.
//! The main app only writes files: the speaker's name and the correction. Because the engine is its own process,
//! the main app's measurement sound goes through the correction too, just like on Windows.
#![allow(dead_code)]

use std::path::PathBuf;

// ---------- the correction text (Equalizer APO's format, the part Sound FOH writes) ----------

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Chan {
    pub gain_db: f64,
    pub delay_ms: f64,
    /// (centre Hz, gain dB, Q)
    pub peaks: Vec<(f64, f64, f64)>,
}

/// Left and right. "Channel: all" (and no Channel line at all) means both.
pub fn parse(text: &str) -> [Chan; 2] {
    let mut ch: [Chan; 2] = Default::default();
    let mut sel = [true, true];
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        let Some((key, val)) = line.split_once(':') else { continue };
        let key = key.trim().to_ascii_lowercase();
        let words: Vec<&str> = val.split_whitespace().collect();
        let num = |i: usize| words.get(i).and_then(|w| w.replace(',', ".").parse::<f64>().ok());
        match key.as_str() {
            "channel" => {
                let mut s = [false, false];
                for w in &words {
                    match w.to_ascii_uppercase().as_str() {
                        "ALL" => s = [true, true],
                        "L" | "1" => s[0] = true,
                        "R" | "2" => s[1] = true,
                        _ => {}
                    }
                }
                sel = s;
            }
            "device" => {}
            "preamp" => {
                if let Some(g) = num(0) {
                    each(&mut ch, sel, |c| c.gain_db += g);
                }
            }
            "delay" => {
                if let Some(d) = num(0) {
                    let ms = if words.get(1).map_or(false, |u| u.eq_ignore_ascii_case("samples")) { d / 48.0 } else { d };
                    each(&mut ch, sel, |c| c.delay_ms += ms);
                }
            }
            k if k.starts_with("filter") => {
                // ON PK Fc <f> Hz Gain <g> dB Q <q>
                let up: Vec<String> = words.iter().map(|w| w.to_ascii_uppercase()).collect();
                if up.first().map(String::as_str) != Some("ON") || up.get(1).map(String::as_str) != Some("PK") {
                    continue;
                }
                let after = |name: &str| up.iter().position(|w| w == name).and_then(|i| num(i + 1));
                if let (Some(f), Some(g), Some(q)) = (after("FC"), after("GAIN"), after("Q")) {
                    if f > 0.0 && q > 0.0 {
                        each(&mut ch, sel, |c| c.peaks.push((f, g, q)));
                    }
                }
            }
            _ => {}
        }
    }
    ch
}

fn each(ch: &mut [Chan; 2], sel: [bool; 2], mut f: impl FnMut(&mut Chan)) {
    for (c, on) in ch.iter_mut().zip(sel) {
        if on {
            f(c)
        }
    }
}

// ---------- the filters ----------

/// RBJ peaking filter, the same formula as Equalizer APO's PK and ui/dsp.js `peaking`.
#[derive(Clone, Copy, Debug, Default)]
pub struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    pub fn peaking(fs: f64, f0: f64, g: f64, q: f64) -> Self {
        let a = 10f64.powf(g / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let al = w0.sin() / (2.0 * q);
        let c = w0.cos();
        let a0 = 1.0 + al / a;
        Biquad { b0: (1.0 + al * a) / a0, b1: -2.0 * c / a0, b2: (1.0 - al * a) / a0, a1: -2.0 * c / a0, a2: (1.0 - al / a) / a0, z1: 0.0, z2: 0.0 }
    }
    #[inline]
    fn run(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
    /// Gain in dB at `f`.
    pub fn db(&self, f: f64, fs: f64) -> f64 {
        let w = 2.0 * std::f64::consts::PI * f / fs;
        let (c1, s1, c2, s2) = (w.cos(), w.sin(), (2.0 * w).cos(), (2.0 * w).sin());
        let (nr, ni) = (self.b0 + self.b1 * c1 + self.b2 * c2, -(self.b1 * s1 + self.b2 * s2));
        let (dr, di) = (1.0 + self.a1 * c1 + self.a2 * c2, -(self.a1 * s1 + self.a2 * s2));
        10.0 * ((nr * nr + ni * ni) / (dr * dr + di * di)).log10()
    }
}

const MAX_DELAY_MS: f64 = 100.0;

struct Line {
    gain: f64,
    bq: Vec<Biquad>,
    buf: Vec<f32>,
    pos: usize,
}

/// The correction for one sample rate, ready to run on the audio thread.
pub struct Proc {
    ch: [Line; 2],
}

impl Proc {
    pub fn new(plan: &[Chan; 2], fs: f64) -> Self {
        let line = |c: &Chan| {
            let n = ((c.delay_ms.clamp(0.0, MAX_DELAY_MS) / 1000.0) * fs).round() as usize;
            Line {
                gain: 10f64.powf(c.gain_db.clamp(-60.0, 24.0) / 20.0),
                bq: c.peaks.iter().filter(|p| p.0 < fs * 0.49).map(|&(f, g, q)| Biquad::peaking(fs, f, g.clamp(-30.0, 30.0), q)).collect(),
                buf: vec![0.0; n],
                pos: 0,
            }
        };
        Proc { ch: [line(&plan[0]), line(&plan[1])] }
    }
    /// Interleaved stereo, in place.
    pub fn run(&mut self, x: &mut [f32]) {
        for fr in x.chunks_exact_mut(2) {
            for (s, l) in fr.iter_mut().zip(self.ch.iter_mut()) {
                let mut v = *s as f64 * l.gain;
                for b in l.bq.iter_mut() {
                    v = b.run(v);
                }
                let mut out = v as f32;
                if !l.buf.is_empty() {
                    std::mem::swap(&mut out, &mut l.buf[l.pos]);
                    l.pos = (l.pos + 1) % l.buf.len();
                }
                *s = out.clamp(-1.0, 1.0);
            }
        }
    }
}

// ---------- files shared by the app and the engine ----------

const LABEL: &str = "com.sfoh.eqengine";

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"))
}
/// The app's data folder (the same one Tauri uses for the identifier com.sfoh.app).
pub fn data_dir() -> PathBuf {
    home().join("Library/Application Support/com.sfoh.app")
}
fn correction_path() -> PathBuf {
    data_dir().join("soundfoh.txt")
}
fn device_path() -> PathBuf {
    data_dir().join("eq-device.txt")
}
/// What the engine is doing, rewritten every second: "<unix secs>\t<state>\t<device>\t<detail>".
fn state_path() -> PathBuf {
    data_dir().join("eq-engine.txt")
}
fn agent_path() -> PathBuf {
    home().join("Library/LaunchAgents").join(format!("{LABEL}.plist"))
}

fn write_atomic(p: &std::path::Path, text: &str) -> Result<(), String> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, p).map_err(|e| e.to_string())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ---------- macOS only: the engine and the commands ----------

#[cfg(target_os = "macos")]
mod sys {
    use std::ffi::{c_char, c_void};
    #[repr(C)]
    pub struct Tap {
        _p: [u8; 0],
    }
    pub type Cb = extern "C" fn(*mut c_void, *mut f32, u32);
    extern "C" {
        pub fn sfoh_default_output_name(buf: *mut c_char, len: usize) -> bool;
        pub fn sfoh_output_exists(name: *const c_char) -> bool;
        pub fn sfoh_tap_start(name: *const c_char, cb: Cb, ctx: *mut c_void, rate: *mut f64, err: *mut c_char, errlen: usize) -> *mut Tap;
        pub fn sfoh_tap_alive(s: *mut Tap) -> bool;
        pub fn sfoh_tap_blocks(s: *mut Tap) -> u64;
        pub fn sfoh_tap_rate(s: *mut Tap) -> f64;
        pub fn sfoh_tap_stop(s: *mut Tap);
        pub fn getuid() -> u32;
    }
}

#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::eapo::{device_name, Status};
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn cstr_buf(f: impl FnOnce(*mut c_char, usize) -> bool) -> Option<String> {
        let mut buf = vec![0 as c_char; 512];
        if !f(buf.as_mut_ptr(), buf.len()) {
            return None;
        }
        Some(unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
    }
    pub fn default_output() -> Option<String> {
        cstr_buf(|p, n| unsafe { sys::sfoh_default_output_name(p, n) })
    }
    fn output_exists(name: &str) -> bool {
        CString::new(name).map_or(false, |c| unsafe { sys::sfoh_output_exists(c.as_ptr()) })
    }

    // ----- the engine process -----

    struct Shared {
        proc: Mutex<Option<Proc>>,
    }

    extern "C" fn process(ctx: *mut c_void, buf: *mut f32, frames: u32) {
        let sh = unsafe { &*(ctx as *const Shared) };
        let x = unsafe { std::slice::from_raw_parts_mut(buf, frames as usize * 2) };
        // never wait on the audio thread: while a new correction is being swapped in, this block passes as it is
        if let Ok(mut g) = sh.proc.try_lock() {
            if let Some(p) = g.as_mut() {
                p.run(x);
            }
        }
    }

    struct Session {
        tap: *mut sys::Tap,
        device: String,
        rate: f64,
        /// the speaker's own sample rate when the tap started
        out_rate: f64,
        /// audio blocks seen at the last check, and when that count last grew
        blocks: u64,
        moved: Instant,
    }
    /// The sound stopped flowing through the tap this long ago: start the tap again.
    const STALL: Duration = Duration::from_secs(2);
    impl Drop for Session {
        fn drop(&mut self) {
            unsafe { sys::sfoh_tap_stop(self.tap) }
        }
    }

    fn mtime(p: &std::path::Path) -> Option<std::time::SystemTime> {
        std::fs::metadata(p).and_then(|m| m.modified()).ok()
    }

    fn report(state: &str, device: &str, detail: &str) {
        let clean = |s: &str| s.replace(['\t', '\n'], " ");
        let _ = write_atomic(&state_path(), &format!("{}\t{}\t{}\t{}", now_secs(), state, clean(device), clean(detail)));
    }

    /// Runs until the process is stopped. The tap is open only while the Mac plays through the chosen speaker;
    /// any other output (headphones, AirPods...) is left alone.
    pub fn engine_main() -> i32 {
        let shared: &'static Shared = Box::leak(Box::new(Shared { proc: Mutex::new(None) }));
        let mut session: Option<Session> = None;
        let mut text_seen: Option<(Option<std::time::SystemTime>, f64)> = None;
        let mut last_report = Instant::now() - Duration::from_secs(10);
        let mut retry_at = Instant::now();
        let mut detail = String::new();
        loop {
            let want = std::fs::read_to_string(device_path()).map(|s| s.trim().to_string()).unwrap_or_default();
            let def = default_output().unwrap_or_default();
            let should = !want.is_empty() && want == def;

            // close the tap when the speaker isn't the Mac's output any more, or vanished; start it again when
            // Core Audio stopped calling it (sleep, the Mac's audio restarting) or the speaker's sample rate
            // changed (the filters are built for one rate)
            if let Some(s) = &mut session {
                let blocks = unsafe { sys::sfoh_tap_blocks(s.tap) };
                if blocks != s.blocks {
                    s.blocks = blocks;
                    s.moved = Instant::now();
                }
                let rate = unsafe { sys::sfoh_tap_rate(s.tap) };
                let stalled = s.moved.elapsed() > STALL;
                let new_rate = rate > 0.0 && s.out_rate > 0.0 && (rate - s.out_rate).abs() > 0.5;
                if !should || s.device != want || !unsafe { sys::sfoh_tap_alive(s.tap) } || stalled || new_rate {
                    if stalled {
                        retry_at = Instant::now() + Duration::from_secs(1);
                    }
                    session = None;
                    text_seen = None;
                }
            }
            if session.is_none() && should && Instant::now() >= retry_at {
                let name = CString::new(want.clone()).unwrap_or_default();
                let mut rate = 0f64;
                let mut err = vec![0 as c_char; 256];
                let tap = unsafe { sys::sfoh_tap_start(name.as_ptr(), process, shared as *const Shared as *mut c_void, &mut rate, err.as_mut_ptr(), err.len()) };
                if tap.is_null() {
                    detail = unsafe { CStr::from_ptr(err.as_ptr()) }.to_string_lossy().into_owned();
                    retry_at = Instant::now() + Duration::from_secs(3);
                } else {
                    detail.clear();
                    let out_rate = unsafe { sys::sfoh_tap_rate(tap) };
                    session = Some(Session { tap, device: want.clone(), rate, out_rate, blocks: 0, moved: Instant::now() });
                }
            }

            // a new correction text (or a new sample rate): build the filters, then swap them in
            if let Some(s) = &session {
                let m = mtime(&correction_path());
                if text_seen != Some((m, s.rate)) {
                    let text = std::fs::read_to_string(correction_path()).unwrap_or_default();
                    let p = Proc::new(&parse(&text), s.rate);
                    *shared.proc.lock().unwrap() = Some(p);
                    text_seen = Some((m, s.rate));
                }
            }

            if last_report.elapsed() >= Duration::from_secs(1) {
                let state = if session.is_some() { "on" } else if !should { "idle" } else { "error" };
                report(state, &want, &detail);
                last_report = Instant::now();
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    // ----- launchd: the engine starts at login and is restarted if it stops -----

    fn uid() -> u32 {
        unsafe { sys::getuid() }
    }
    fn esc_xml(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }
    fn agent_plist(exe: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{}</string><string>--eq-engine</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
"#,
            esc_xml(exe)
        )
    }
    fn launchctl(args: &[&str]) -> bool {
        std::process::Command::new("/bin/launchctl").args(args).output().map_or(false, |o| o.status.success())
    }
    /// Writes the login item and (re)starts the engine when it isn't running from this copy of the app.
    fn ensure_agent(force: bool) -> Result<(), String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        let plist = agent_plist(&exe);
        let path = agent_path();
        let same = std::fs::read_to_string(&path).map_or(false, |t| t == plist);
        let domain = format!("gui/{}", uid());
        let service = format!("{domain}/{LABEL}");
        let loaded = launchctl(&["print", &service]);
        if same && loaded && !force {
            return Ok(());
        }
        write_atomic(&path, &plist)?;
        if loaded {
            launchctl(&["bootout", &service]);
            std::thread::sleep(Duration::from_millis(300));
        }
        if !launchctl(&["bootstrap", &domain, &path.to_string_lossy()]) {
            // a bootout can still be finishing: try once more
            std::thread::sleep(Duration::from_millis(800));
            if !launchctl(&["bootstrap", &domain, &path.to_string_lossy()]) {
                return Err("보정 엔진을 시작하지 못했어요".into());
            }
        }
        Ok(())
    }

    struct EngineState {
        fresh: bool,
        state: String,
        device: String,
        detail: String,
    }
    fn engine_state() -> Option<EngineState> {
        let t = std::fs::read_to_string(state_path()).ok()?;
        let mut it = t.splitn(4, '\t');
        let at: u64 = it.next()?.parse().ok()?;
        Some(EngineState {
            fresh: now_secs().saturating_sub(at) <= 3,
            state: it.next().unwrap_or("").into(),
            device: it.next().unwrap_or("").into(),
            detail: it.next().unwrap_or("").trim().into(),
        })
    }

    // ----- the commands (same names as Equalizer APO on Windows) -----

    pub fn status(device: &str) -> Status {
        let name = device_name(device);
        let chosen = std::fs::read_to_string(device_path()).map(|s| s.trim().to_string()).unwrap_or_default();
        let st = engine_state();
        let running = st.as_ref().map_or(false, |s| s.fresh);
        let mine = running && chosen == name;
        Status {
            installed: true,
            found: output_exists(name),
            enabled: mine && agent_path().is_file(),
            config_dir: Some(data_dir().to_string_lossy().into_owned()),
            mac: true,
            active: mine && st.as_ref().map_or(false, |s| s.state == "on" && s.device == name),
            error: st.filter(|s| s.fresh && s.state == "error" && !s.detail.is_empty()).map(|s| s.detail),
            ..Default::default()
        }
    }

    /// Picks the speaker and makes sure the engine runs. The first time, the Mac asks for permission to
    /// record system audio (shown by the engine).
    pub fn enable(device: &str, _mode: &str) -> Result<Status, String> {
        let name = device_name(device).to_string();
        if !output_exists(&name) {
            return Err("이 스피커를 Mac 오디오 장치 목록에서 찾지 못했어요".into());
        }
        write_atomic(&device_path(), &name)?;
        ensure_agent(false)?;
        // wait for the engine to report on this speaker (it rereads the speaker file every 0.1 s)
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(8) {
            std::thread::sleep(Duration::from_millis(250));
            if let Some(s) = engine_state() {
                if s.fresh && s.device == name && (s.state == "on" || s.state == "idle") {
                    break;
                }
            }
        }
        Ok(status(device))
    }

    pub fn write_correction(text: &str) -> Result<(), String> {
        write_atomic(&correction_path(), text)
    }

    /// Called first thing in main(): the background copy runs the engine and never opens a window.
    pub fn helper_main() -> Option<i32> {
        if std::env::args().any(|a| a == "--eq-engine") {
            return Some(engine_main());
        }
        // an older copy of the app may still be running as the engine: point the login item at this one
        if agent_path().is_file() {
            std::thread::spawn(|| {
                let _ = ensure_agent(false);
            });
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_sound_foh_text() {
        let t = "Channel: L\r\nPreamp: -1.5 dB\r\nDelay: 0.25 ms\r\nFilter: ON PK Fc 120 Hz Gain -6.0 dB Q 4.00\r\n\
                 Channel: R\r\nFilter: ON PK Fc 80 Hz Gain -3.0 dB Q 2.00\r\nChannel: all\r\nPreamp: -2.0 dB\r\n\
                 Filter: ON PK Fc 1000 Hz Gain 1.0 dB Q 0.70\r\n";
        let c = parse(t);
        assert_eq!(c[0].gain_db, -3.5);
        assert_eq!(c[1].gain_db, -2.0);
        assert_eq!(c[0].delay_ms, 0.25);
        assert_eq!(c[1].delay_ms, 0.0);
        assert_eq!(c[0].peaks, vec![(120.0, -6.0, 4.0), (1000.0, 1.0, 0.7)]);
        assert_eq!(c[1].peaks, vec![(80.0, -3.0, 2.0), (1000.0, 1.0, 0.7)]);
    }

    #[test]
    fn empty_text_is_no_correction() {
        assert_eq!(parse(""), <[Chan; 2]>::default());
        let mut p = Proc::new(&parse(""), 48000.0);
        let mut x = vec![0.25f32, -0.5, 0.1, 0.2];
        p.run(&mut x);
        assert_eq!(x, vec![0.25, -0.5, 0.1, 0.2]);
    }

    #[test]
    fn peak_has_its_gain_at_the_centre() {
        for &(f, g, q) in &[(100.0, -6.0, 4.0), (1000.0, 3.0, 1.0), (5000.0, -12.0, 8.0)] {
            let b = Biquad::peaking(48000.0, f, g, q);
            assert!((b.db(f, 48000.0) - g).abs() < 1e-6);
            assert!(b.db(20.0 * f.min(1000.0), 48000.0).abs() < 1.0);
        }
    }

    #[test]
    fn filter_output_matches_its_response() {
        // a sine through the filter comes out with the gain the formula gives (same as ui/dsp.js biquadDb)
        let fs = 48000.0;
        let plan = parse("Filter: ON PK Fc 200 Hz Gain -6 dB Q 2");
        let mut p = Proc::new(&plan, fs);
        let n = 48000;
        let mut x: Vec<f32> = (0..n).flat_map(|i| {
            let v = (2.0 * std::f64::consts::PI * 200.0 * i as f64 / fs).sin() as f32 * 0.5;
            [v, v]
        }).collect();
        p.run(&mut x);
        let tail = &x[n..];
        let peak = tail.iter().step_by(2).fold(0f32, |m, v| m.max(v.abs()));
        let db = 20.0 * (peak as f64 / 0.5).log10();
        assert!((db + 6.0).abs() < 0.05, "{db}");
    }

    #[test]
    fn delay_moves_one_channel() {
        let fs = 48000.0;
        let mut p = Proc::new(&parse("Channel: R\nDelay: 1 ms"), fs);
        let mut x = vec![0f32; 2 * 100];
        x[0] = 1.0;
        x[1] = 1.0;
        p.run(&mut x);
        assert_eq!(x[0], 1.0);
        assert_eq!(x[1], 0.0);
        assert_eq!(x[2 * 48 + 1], 1.0);
    }
}
