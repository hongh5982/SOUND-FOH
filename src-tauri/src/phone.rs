//! Phone as the measurement mic.
//!
//! The PC opens a small https server that only answers on the local network. The PC screen shows a QR
//! code with the PC's address and a one-time key; the phone's camera opens that address in the phone's
//! browser, which loads the measuring page (`phone/phone.html`) straight from this server.
//!
//! Browsers only give a page the microphone over https, so the server uses a self-signed certificate
//! that is made once and kept in the app's data folder (the phone's browser warns about it the first time).
//!
//! Talking to the phone is plain polling: the page posts its level a few times a second and gets the next
//! command back. A measurement is recorded whole on the phone and sent in one piece when it ends, so a
//! shaky Wi‑Fi can't cut holes into it. Lining the recording up with the PC's clock is done afterwards
//! with two sync chirps (see `ui/sync.js`).

use serde::Serialize;
use std::io::Read;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PORTS: [u16; 4] = [47800, 47801, 47802, 47803];
/// The phone counts as connected while it has polled within this time.
const ALIVE: Duration = Duration::from_millis(2500);
/// A recording longer than this is refused (a full measurement is about 30 s).
const MAX_UPLOAD: usize = 64 * 1024 * 1024;

const PAGE: &str = include_str!("../phone/phone.html");
const WORKLET: &str = include_str!("../phone/rec-worklet.js");

#[derive(Default)]
struct State {
    key: String,
    last_seen: Option<Instant>,
    agent: String,
    /// Peak level (dBFS) reported since the PC last read it.
    peak: f32,
    rate: u32,
    /// "idle" (page open, mic not started), "ready" (mic on), "rec", "sending", "error"
    phone_state: String,
    phone_err: String,
    /// The command the phone should act on next, as JSON. Commands carry increasing ids.
    seq: u64,
    cmd: Option<serde_json::Value>,
    /// Id of the recording the phone is busy with (it says so in each poll).
    rec_id: u64,
    /// Finished recording: id, sample rate, f32 little-endian samples.
    take: Option<(u64, u32, Vec<u8>)>,
    /// Name of the Wi‑Fi the PC is on (shown on the phone page when the link drops).
    net: String,
}

pub struct Phone {
    st: Arc<Mutex<State>>,
    server: Mutex<Option<(u16, Arc<tiny_http::Server>)>>,
}

#[derive(Serialize)]
pub struct Link {
    pub url: String,
    pub ip: String,
    pub port: u16,
    /// QR code of the url, as an SVG picture.
    pub qr: String,
}

#[derive(Serialize)]
pub struct Status {
    pub connected: bool,
    /// What the phone page says it is doing: idle, ready, rec, sending, error
    pub state: String,
    pub error: String,
    pub agent: String,
    pub rate: u32,
    pub rec_id: u64,
    /// Id of the recording that has arrived on the PC (0 = none).
    pub take_id: u64,
    pub take_rate: u32,
}

fn random_key() -> String {
    let mut b = [0u8; 12];
    if getrandom(&mut b).is_err() {
        // fallback: time-based (still only valid on the local network)
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        b.copy_from_slice(&t.to_le_bytes()[..12]);
    }
    b.iter().map(|v| format!("{v:02x}")).collect()
}

fn getrandom(buf: &mut [u8]) -> Result<(), ()> {
    // ring's SystemRandom is already linked in for TLS
    use ring::rand::SecureRandom;
    ring::rand::SystemRandom::new().fill(buf).map_err(|_| ())
}

/// The PC's address on the local network: the one the PC would use to reach the internet.
/// Nothing is sent; connecting a UDP socket only picks the route.
pub fn local_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?; // documentation-only address, never answered
    let ip = s.local_addr().ok()?.ip();
    if ip.is_unspecified() || ip.is_loopback() { None } else { Some(ip) }
}

#[derive(Serialize, Clone, Default)]
pub struct Net {
    /// "wifi", "wired", or "" when it can't be told
    pub kind: String,
    /// The Wi‑Fi name (SSID); for a wired link, Windows' name for the network
    pub name: String,
}

/// Which network the PC reaches the phone through: Wi‑Fi (and its name) or a cable.
/// Asks Windows through a hidden PowerShell; takes about a second, so it's done apart from `start`.
#[cfg(windows)]
pub fn network(ip: IpAddr) -> Net {
    use std::os::windows::process::CommandExt;
    const NO_WINDOW: u32 = 0x0800_0000;
    // The name comes back as hex of its UTF-8 bytes, so Korean names survive the console's code page.
    // Windows names a Wi-Fi network after its SSID (the connection profile name), so no netsh output is read.
    let script = format!(
        r#"$ErrorActionPreference='SilentlyContinue'
$a = Get-NetIPAddress -IPAddress '{ip}' | Select-Object -First 1
if (-not $a) {{ exit }}
$i = $a.InterfaceIndex
$ad = Get-NetAdapter -InterfaceIndex $i
$wifi = ($ad.NdisPhysicalMedium -eq 9) -or ($ad.PhysicalMediaType -match '802\.11')
$name = (Get-NetConnectionProfile -InterfaceIndex $i | Select-Object -First 1).Name
$hex = ([Text.Encoding]::UTF8.GetBytes([string]$name) | ForEach-Object {{ $_.ToString('x2') }}) -join ''
if ($wifi) {{ 'wifi ' + $hex }} else {{ 'wired ' + $hex }}"#
    );
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .creation_flags(NO_WINDOW)
        .output();
    let text = match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        Err(_) => return Net::default(),
    };
    let (kind, hex) = text.split_once(' ').unwrap_or((text.as_str(), ""));
    if kind != "wifi" && kind != "wired" {
        return Net::default();
    }
    let bytes: Vec<u8> = (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
    Net { kind: kind.to_string(), name: String::from_utf8_lossy(&bytes).chars().take(64).collect() }
}

#[cfg(not(windows))]
pub fn network(_ip: IpAddr) -> Net {
    Net::default()
}

/// The certificate and key, made once and kept next to the app's other files.
fn certificate(dir: &Path) -> Result<(Vec<u8>, Vec<u8>), String> {
    let (cp, kp) = (dir.join("phone-cert.pem"), dir.join("phone-key.pem"));
    if let (Ok(c), Ok(k)) = (std::fs::read(&cp), std::fs::read(&kp)) {
        if !c.is_empty() && !k.is_empty() {
            return Ok((c, k));
        }
    }
    let mut params = rcgen::CertificateParams::new(vec!["soundfoh.local".to_string()]).map_err(|e| e.to_string())?;
    params.distinguished_name.push(rcgen::DnType::CommonName, "Sound FOH");
    params.distinguished_name.push(rcgen::DnType::OrganizationName, "Sound FOH");
    // valid for about 27 months (phones are strict about longer lifetimes)
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(820);
    let key = rcgen::KeyPair::generate().map_err(|e| e.to_string())?;
    let cert = params.self_signed(&key).map_err(|e| e.to_string())?;
    let (c, k) = (cert.pem().into_bytes(), key.serialize_pem().into_bytes());
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::write(&cp, &c).map_err(|e| e.to_string())?;
    std::fs::write(&kp, &k).map_err(|e| e.to_string())?;
    Ok((c, k))
}

fn qr_svg(text: &str) -> String {
    match qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M) {
        Ok(code) => code
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(168, 168)
            .quiet_zone(false)
            .dark_color(qrcode::render::svg::Color("#000000"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build(),
        Err(_) => String::new(),
    }
}

impl Phone {
    pub fn new() -> Self {
        Self { st: Arc::new(Mutex::new(State::default())), server: Mutex::new(None) }
    }

    /// Starts the server (once) and returns the address for the QR code.
    /// `fresh` makes a new key, so a phone that was linked before has to scan again.
    pub fn start(&self, data_dir: &Path, fresh: bool) -> Result<Link, String> {
        let ip = local_ip().ok_or("PC가 네트워크에 연결돼 있지 않아요. Wi‑Fi나 랜선을 확인해 주세요.")?;
        {
            let mut st = self.st.lock().unwrap();
            if st.key.is_empty() || fresh {
                let net = std::mem::take(&mut st.net);
                *st = State { key: random_key(), peak: -120.0, net, ..State::default() };
            }
        }
        let port = {
            let mut srv = self.server.lock().unwrap();
            if srv.is_none() {
                *srv = Some(self.open(data_dir)?);
            }
            srv.as_ref().unwrap().0
        };
        let key = self.st.lock().unwrap().key.clone();
        let url = format!("https://{ip}:{port}/?k={key}");
        Ok(Link { qr: qr_svg(&url), url, ip: ip.to_string(), port })
    }

    fn open(&self, data_dir: &Path) -> Result<(u16, Arc<tiny_http::Server>), String> {
        let (certificate, private_key) = certificate(data_dir)?;
        let mut last = String::new();
        for port in PORTS {
            let cfg = tiny_http::ServerConfig {
                addr: tiny_http::ConfigListenAddr::from_socket_addrs(SocketAddr::from(([0, 0, 0, 0], port))).map_err(|e| e.to_string())?,
                ssl: Some(tiny_http::SslConfig { certificate: certificate.clone(), private_key: private_key.clone() }),
            };
            match tiny_http::Server::new(cfg) {
                Ok(s) => {
                    let s = Arc::new(s);
                    let (srv, st) = (s.clone(), self.st.clone());
                    std::thread::spawn(move || {
                        for req in srv.incoming_requests() {
                            let st = st.clone();
                            std::thread::spawn(move || handle(req, &st));
                        }
                    });
                    return Ok((port, s));
                }
                Err(e) => last = e.to_string(),
            }
        }
        Err(format!("휴대폰 연결 창구를 열지 못했어요: {last}"))
    }

    /// Remembers the PC's Wi‑Fi name so the phone page can show it.
    pub fn set_net(&self, name: &str) {
        self.st.lock().unwrap().net = name.to_string();
    }

    pub fn status(&self) -> Status {
        let st = self.st.lock().unwrap();
        Status {
            connected: st.last_seen.map(|t| t.elapsed() < ALIVE).unwrap_or(false),
            state: st.phone_state.clone(),
            error: st.phone_err.clone(),
            agent: st.agent.clone(),
            rate: st.rate,
            rec_id: st.rec_id,
            take_id: st.take.as_ref().map(|t| t.0).unwrap_or(0),
            take_rate: st.take.as_ref().map(|t| t.1).unwrap_or(0),
        }
    }

    /// Peak since the last call, in dBFS (-120 when silent or not connected).
    pub fn level(&self) -> f32 {
        let mut st = self.st.lock().unwrap();
        let p = st.peak;
        st.peak = -120.0;
        p
    }

    /// Tells the phone to start recording. Returns the recording's id.
    pub fn record(&self) -> u64 {
        let mut st = self.st.lock().unwrap();
        st.seq += 1;
        let id = st.seq;
        st.take = None;
        st.cmd = Some(serde_json::json!({ "id": id, "do": "rec" }));
        id
    }

    /// Tells the phone the sound is over: stop recording and send the file.
    pub fn end(&self, id: u64) {
        let mut st = self.st.lock().unwrap();
        st.seq += 1;
        let seq = st.seq;
        st.cmd = Some(serde_json::json!({ "id": seq, "do": "end", "rec": id }));
    }

    /// Throws a recording away (the measurement was stopped).
    pub fn cancel(&self) {
        let mut st = self.st.lock().unwrap();
        st.seq += 1;
        let seq = st.seq;
        st.cmd = Some(serde_json::json!({ "id": seq, "do": "cancel" }));
        st.take = None;
    }

    /// The recording as f32 little-endian bytes (sample rate in `status().take_rate`).
    pub fn take(&self) -> Vec<u8> {
        self.st.lock().unwrap().take.as_ref().map(|t| t.2.clone()).unwrap_or_default()
    }
}

fn header(name: &str, value: &str) -> tiny_http::Header {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap()
}

fn reply(req: tiny_http::Request, code: u16, kind: &str, body: Vec<u8>) {
    let r = tiny_http::Response::from_data(body)
        .with_status_code(code)
        .with_header(header("Content-Type", kind))
        .with_header(header("Cache-Control", "no-store"));
    let _ = req.respond(r);
}

fn query<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    let q = url.split_once('?')?.1;
    q.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == name).then_some(v)
    })
}

fn handle(mut req: tiny_http::Request, st: &Arc<Mutex<State>>) {
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    match (req.method(), path.as_str()) {
        (tiny_http::Method::Get, "/") => return reply(req, 200, "text/html; charset=utf-8", PAGE.as_bytes().to_vec()),
        (tiny_http::Method::Get, "/rec-worklet.js") => return reply(req, 200, "text/javascript; charset=utf-8", WORKLET.as_bytes().to_vec()),
        (tiny_http::Method::Get, "/favicon.ico") => return reply(req, 404, "text/plain", vec![]),
        _ => {}
    }
    // everything else needs the key from the QR code
    let key_ok = {
        let s = st.lock().unwrap();
        !s.key.is_empty() && query(&url, "k") == Some(s.key.as_str())
    };
    if !key_ok {
        return reply(req, 403, "application/json", br#"{"error":"key"}"#.to_vec());
    }
    let limit = if path == "/api/take" { MAX_UPLOAD } else { 64 * 1024 };
    let mut body = Vec::new();
    if req.as_reader().take(limit as u64 + 1).read_to_end(&mut body).is_err() || body.len() > limit {
        return reply(req, 413, "application/json", br#"{"error":"size"}"#.to_vec());
    }
    match (req.method(), path.as_str()) {
        (tiny_http::Method::Post, "/api/poll") => {
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let mut s = st.lock().unwrap();
            s.last_seen = Some(Instant::now());
            if let Some(a) = v.get("agent").and_then(|a| a.as_str()) {
                s.agent = a.chars().take(200).collect();
            }
            if let Some(r) = v.get("rate").and_then(|r| r.as_u64()) {
                s.rate = r as u32;
            }
            if let Some(p) = v.get("peak").and_then(|p| p.as_f64()) {
                s.peak = s.peak.max(p as f32);
            }
            s.phone_state = v.get("state").and_then(|x| x.as_str()).unwrap_or("idle").chars().take(20).collect();
            s.phone_err = v.get("error").and_then(|x| x.as_str()).unwrap_or("").chars().take(300).collect();
            s.rec_id = v.get("rec").and_then(|x| x.as_u64()).unwrap_or(0);
            // the phone says which command it has acted on; it is then removed
            let done = v.get("ack").and_then(|x| x.as_u64()).unwrap_or(0);
            if s.cmd.as_ref().and_then(|c| c.get("id")).and_then(|i| i.as_u64()).map(|i| i <= done).unwrap_or(false) {
                s.cmd = None;
            }
            let out = serde_json::json!({ "cmd": s.cmd, "net": s.net });
            drop(s);
            reply(req, 200, "application/json", out.to_string().into_bytes())
        }
        (tiny_http::Method::Post, "/api/take") => {
            let id: u64 = query(&url, "id").and_then(|v| v.parse().ok()).unwrap_or(0);
            let rate: u32 = query(&url, "rate").and_then(|v| v.parse().ok()).unwrap_or(0);
            if id == 0 || !(8000..=192_000).contains(&rate) || body.len() % 4 != 0 {
                return reply(req, 400, "application/json", br#"{"error":"bad"}"#.to_vec());
            }
            {
                let mut s = st.lock().unwrap();
                s.last_seen = Some(Instant::now());
                s.take = Some((id, rate, body));
            }
            reply(req, 200, "application/json", br#"{"ok":true}"#.to_vec())
        }
        _ => reply(req, 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
    }
}

/// Where the certificate lives (inside the app data folder).
pub fn cert_dir(app_data: PathBuf) -> PathBuf {
    app_data.join("phone")
}
