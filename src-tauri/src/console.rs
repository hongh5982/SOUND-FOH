//! Behringer X32 / Midas M32 remote control over OSC (UDP port 10023).
//!
//! Sound FOH only ever touches the addresses it is handed (main LR EQ, one FX slot, the main insert and two
//! output delays). Before the first write it reads every one of them and keeps them in a backup file, so
//! `restore` can put the console back exactly as it was. Every write is read back and compared; if the console
//! does not hold what was sent, the backup is written back and the apply fails.
//!
//! Plain std + serde: no Tauri here, so the tests run on their own (tests/console-rs).

use serde::{Deserialize, Serialize};
use std::net::{SocketAddr, UdpSocket};
use std::path::Path;
use std::time::{Duration, Instant};

pub const PORT: u16 = 10023;

// ---------- OSC encoding (only what the X32 uses: int32, float32, string; big endian) ----------

#[derive(Clone, Debug, PartialEq)]
pub enum Arg {
    I(i32),
    F(f32),
    S(String),
}

fn pad(buf: &mut Vec<u8>) {
    buf.push(0);
    while buf.len() % 4 != 0 {
        buf.push(0);
    }
}

pub fn encode(addr: &str, args: &[Arg]) -> Vec<u8> {
    let mut b = addr.as_bytes().to_vec();
    pad(&mut b);
    let mut tags = String::from(",");
    for a in args {
        tags.push(match a {
            Arg::I(_) => 'i',
            Arg::F(_) => 'f',
            Arg::S(_) => 's',
        });
    }
    b.extend_from_slice(tags.as_bytes());
    pad(&mut b);
    for a in args {
        match a {
            Arg::I(v) => b.extend_from_slice(&v.to_be_bytes()),
            Arg::F(v) => b.extend_from_slice(&v.to_be_bytes()),
            Arg::S(s) => {
                b.extend_from_slice(s.as_bytes());
                pad(&mut b);
            }
        }
    }
    b
}

fn read_str(b: &[u8], at: &mut usize) -> Option<String> {
    let start = *at;
    let end = start + b.get(start..)?.iter().position(|&c| c == 0)?;
    let s = String::from_utf8_lossy(&b[start..end]).into_owned();
    *at = (end + 4) & !3;
    Some(s)
}

pub fn decode(b: &[u8]) -> Option<(String, Vec<Arg>)> {
    let mut at = 0;
    let addr = read_str(b, &mut at)?;
    if at >= b.len() {
        return Some((addr, vec![]));
    }
    let tags = read_str(b, &mut at)?;
    let mut args = vec![];
    for t in tags.chars().skip(1) {
        match t {
            'i' | 'f' => {
                let w: [u8; 4] = b.get(at..at + 4)?.try_into().ok()?;
                at += 4;
                args.push(if t == 'i' { Arg::I(i32::from_be_bytes(w)) } else { Arg::F(f32::from_be_bytes(w)) });
            }
            's' => args.push(Arg::S(read_str(b, &mut at)?)),
            _ => return None,
        }
    }
    Some((addr, args))
}

// ---------- one console ----------

pub struct Conn {
    sock: UdpSocket,
    to: SocketAddr,
}

impl Conn {
    pub fn open(ip: &str) -> Result<Conn, String> {
        Conn::open_port(ip, PORT)
    }

    pub fn open_port(ip: &str, port: u16) -> Result<Conn, String> {
        let to: SocketAddr = format!("{ip}:{port}").parse().map_err(|_| format!("콘솔 주소가 올바르지 않아요: {ip}"))?;
        let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
        sock.set_read_timeout(Some(Duration::from_millis(250))).map_err(|e| e.to_string())?;
        Ok(Conn { sock, to })
    }

    fn send(&self, addr: &str, args: &[Arg]) -> Result<(), String> {
        self.sock.send_to(&encode(addr, args), self.to).map(|_| ()).map_err(|e| e.to_string())
    }

    /// Asks the console for one value (the address with no arguments); tries three times.
    pub fn get(&self, addr: &str) -> Result<Arg, String> {
        let mut buf = [0u8; 2048];
        for _ in 0..3 {
            self.send(addr, &[])?;
            let until = Instant::now() + Duration::from_millis(400);
            while Instant::now() < until {
                match self.sock.recv_from(&mut buf) {
                    Ok((n, from)) if from.ip() == self.to.ip() => {
                        if let Some((a, mut args)) = decode(&buf[..n]) {
                            if a == addr && !args.is_empty() {
                                return Ok(args.remove(0));
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        }
        Err(format!("콘솔이 답하지 않아요 ({addr})"))
    }

    pub fn set(&self, addr: &str, v: &Arg) -> Result<(), String> {
        self.send(addr, std::slice::from_ref(v))
    }
}

// ---------- finding consoles ----------

#[derive(Serialize, Clone, Debug)]
pub struct Found {
    pub ip: String,
    pub name: String,
    pub model: String,
    pub version: String,
}

/// Looks for X32 / M32 consoles: asks /xinfo on the local network (broadcast) and at the given addresses.
pub fn find(extra: &[String], port: u16, wait_ms: u64) -> Result<Vec<Found>, String> {
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    sock.set_broadcast(true).map_err(|e| e.to_string())?;
    sock.set_read_timeout(Some(Duration::from_millis(100))).map_err(|e| e.to_string())?;
    let msg = encode("/xinfo", &[]);
    let _ = sock.send_to(&msg, ("255.255.255.255", port));
    for ip in extra {
        if let Ok(a) = format!("{ip}:{port}").parse::<SocketAddr>() {
            let _ = sock.send_to(&msg, a);
        }
    }
    let mut out: Vec<Found> = vec![];
    let mut buf = [0u8; 1024];
    let until = Instant::now() + Duration::from_millis(wait_ms);
    while Instant::now() < until {
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            if let Some((a, args)) = decode(&buf[..n]) {
                if a != "/xinfo" {
                    continue;
                }
                let s = |i: usize| match args.get(i) {
                    Some(Arg::S(v)) => v.clone(),
                    _ => String::new(),
                };
                let ip = from.ip().to_string();
                if !out.iter().any(|f| f.ip == ip) {
                    out.push(Found { ip, name: s(1), model: s(2), version: s(3) });
                }
            }
        }
    }
    Ok(out)
}

// ---------- apply and restore ----------

/// One value as the page sends it: address, 'i' or 'f', and the number (X32 floats are 0..1).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Msg {
    pub a: String,
    pub t: String,
    pub v: f64,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Backup {
    pub ip: String,
    pub saved: u64,
    pub values: Vec<Msg>,
}

fn to_arg(m: &Msg) -> Result<Arg, String> {
    match m.t.as_str() {
        "i" => Ok(Arg::I(m.v.round() as i32)),
        "f" if (0.0..=1.0).contains(&m.v) => Ok(Arg::F(m.v as f32)),
        _ => Err(format!("보낼 수 없는 값이에요: {} = {}", m.a, m.v)),
    }
}

fn as_msg(addr: &str, a: &Arg) -> Option<Msg> {
    match a {
        Arg::I(v) => Some(Msg { a: addr.into(), t: "i".into(), v: *v as f64 }),
        Arg::F(v) => Some(Msg { a: addr.into(), t: "f".into(), v: *v as f64 }),
        Arg::S(_) => None,
    }
}

fn same(a: &Arg, b: &Arg) -> bool {
    match (a, b) {
        (Arg::I(x), Arg::I(y)) => x == y,
        // the console rounds to its own steps; every value Sound FOH sends is already on a step
        (Arg::F(x), Arg::F(y)) => (x - y).abs() <= 0.0015,
        _ => false,
    }
}

/// Writes the values in order, each read back; an effect type change gets a moment to settle.
fn write_all(c: &Conn, msgs: &[Msg]) -> Result<(), String> {
    for m in msgs {
        let want = to_arg(m)?;
        let mut ok = false;
        for _ in 0..3 {
            c.set(&m.a, &want)?;
            if m.a.ends_with("/type") && m.a.starts_with("/fx/") {
                std::thread::sleep(Duration::from_millis(150));
            }
            if let Ok(got) = c.get(&m.a) {
                if same(&got, &want) {
                    ok = true;
                    break;
                }
            }
        }
        if !ok {
            return Err(format!("콘솔에 값이 들어가지 않았어요 ({})", m.a));
        }
    }
    Ok(())
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Applies a tuning. The first apply on a console reads and keeps every value it will change; a later apply
/// keeps that first backup (it holds the console as it was before Sound FOH), adding only addresses it lacks.
pub fn apply(c: &Conn, ip: &str, msgs: &[Msg], backup: &Path) -> Result<(), String> {
    for m in msgs {
        to_arg(m)?;
    }
    let mut keep: Backup = std::fs::read_to_string(backup)
        .ok()
        .and_then(|s| serde_json::from_str::<Backup>(&s).ok())
        .filter(|b| b.ip == ip)
        .unwrap_or(Backup { ip: ip.into(), saved: now(), values: vec![] });
    for m in msgs {
        if keep.values.iter().any(|v| v.a == m.a) {
            continue;
        }
        let got = c.get(&m.a)?;
        keep.values.push(as_msg(&m.a, &got).ok_or_else(|| format!("읽을 수 없는 값이에요 ({})", m.a))?);
    }
    if let Some(dir) = backup.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(backup, serde_json::to_string_pretty(&keep).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if let Err(e) = write_all(c, msgs) {
        let back = write_all(c, &keep.values);
        return Err(match back {
            Ok(()) => format!("{e}. 콘솔을 원래대로 되돌렸어요."),
            Err(e2) => format!("{e}. 되돌리기도 실패했어요: {e2}"),
        });
    }
    Ok(())
}

/// Puts back every value from the backup, then removes the backup.
pub fn restore(c: &Conn, ip: &str, backup: &Path) -> Result<(), String> {
    let keep: Backup = serde_json::from_str(&std::fs::read_to_string(backup).map_err(|_| "되돌릴 백업이 없어요".to_string())?)
        .map_err(|e| e.to_string())?;
    if keep.ip != ip {
        return Err(format!("백업은 다른 콘솔({})의 것이에요", keep.ip));
    }
    write_all(c, &keep.values)?;
    std::fs::remove_file(backup).map_err(|e| e.to_string())
}

// ---------- tests: a fake X32 on a local port ----------

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    /// A pretend console: keeps values, answers queries and /xinfo. `refuse` addresses ignore writes.
    pub fn fake(start: Vec<(&str, Arg)>, refuse: Vec<&str>) -> (u16, Arc<Mutex<HashMap<String, Arg>>>) {
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = sock.local_addr().unwrap().port();
        let state: Arc<Mutex<HashMap<String, Arg>>> = Arc::new(Mutex::new(start.into_iter().map(|(a, v)| (a.to_string(), v)).collect()));
        let st = state.clone();
        let refuse: Vec<String> = refuse.into_iter().map(String::from).collect();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            loop {
                let Ok((n, from)) = sock.recv_from(&mut buf) else { continue };
                let Some((a, args)) = decode(&buf[..n]) else { continue };
                if a == "/xinfo" {
                    let r = encode("/xinfo", &[Arg::S("127.0.0.1".into()), Arg::S("FOH".into()), Arg::S("X32C".into()), Arg::S("4.06".into())]);
                    let _ = sock.send_to(&r, from);
                } else if args.is_empty() {
                    if let Some(v) = st.lock().unwrap().get(&a).cloned() {
                        let _ = sock.send_to(&encode(&a, &[v]), from);
                    }
                } else if !refuse.contains(&a) {
                    // the console keeps floats on a grid; 1/1000 is close to its finest steps
                    let v = match &args[0] {
                        Arg::F(x) => Arg::F((x * 1000.0).round() / 1000.0),
                        o => o.clone(),
                    };
                    st.lock().unwrap().insert(a, v);
                }
            }
        });
        (port, state)
    }

    fn m(a: &str, t: &str, v: f64) -> Msg {
        Msg { a: a.into(), t: t.into(), v }
    }

    #[test]
    fn osc_round_trip() {
        let b = encode("/main/st/eq/1/g", &[Arg::F(0.5)]);
        assert_eq!(b.len() % 4, 0);
        assert_eq!(decode(&b), Some(("/main/st/eq/1/g".into(), vec![Arg::F(0.5)])));
        let b = encode("/xinfo", &[Arg::S("a".into()), Arg::I(-3)]);
        assert_eq!(decode(&b), Some(("/xinfo".into(), vec![Arg::S("a".into()), Arg::I(-3)])));
        assert_eq!(decode(&encode("/info", &[])), Some(("/info".into(), vec![])));
    }

    #[test]
    fn finds_the_console() {
        let (port, _) = fake(vec![], vec![]);
        let f = find(&["127.0.0.1".into()], port, 400).unwrap();
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].model, "X32C");
        assert_eq!(f[0].version, "4.06");
    }

    #[test]
    fn apply_then_restore_puts_everything_back() {
        let start = vec![
            ("/fx/5/type", Arg::I(11)),
            ("/fx/5/par/01", Arg::F(0.25)),
            ("/main/st/eq/1/g", Arg::F(0.5)),
            ("/main/st/eq/on", Arg::I(0)),
        ];
        let (port, st) = fake(start.clone(), vec![]);
        let c = Conn::open_port("127.0.0.1", port).unwrap();
        let dir = std::env::temp_dir().join(format!("sfoh-console-{port}"));
        let bk = dir.join("console-backup.json");
        let msgs = vec![m("/fx/5/type", "i", 0.0), m("/fx/5/par/01", "f", 0.4), m("/main/st/eq/1/g", "f", 0.375), m("/main/st/eq/on", "i", 1.0)];
        apply(&c, "127.0.0.1", &msgs, &bk).unwrap();
        assert_eq!(st.lock().unwrap().get("/main/st/eq/1/g"), Some(&Arg::F(0.375)));
        assert_eq!(st.lock().unwrap().get("/fx/5/type"), Some(&Arg::I(0)));
        // a second apply keeps the first backup: the console as it was before Sound FOH
        apply(&c, "127.0.0.1", &[m("/main/st/eq/1/g", "f", 0.3)], &bk).unwrap();
        restore(&c, "127.0.0.1", &bk).unwrap();
        let now = st.lock().unwrap();
        for (a, v) in &start {
            assert_eq!(now.get(*a), Some(v), "{a}");
        }
        assert!(!bk.exists());
    }

    #[test]
    fn a_value_that_does_not_stick_undoes_the_apply() {
        let start = vec![("/main/st/eq/1/g", Arg::F(0.5)), ("/main/st/eq/on", Arg::I(0))];
        let (port, st) = fake(start, vec!["/main/st/eq/on"]);
        let c = Conn::open_port("127.0.0.1", port).unwrap();
        let bk = std::env::temp_dir().join(format!("sfoh-console-{port}")).join("b.json");
        let e = apply(&c, "127.0.0.1", &[m("/main/st/eq/1/g", "f", 0.25), m("/main/st/eq/on", "i", 1.0)], &bk).unwrap_err();
        assert!(e.contains("되돌렸어요"), "{e}");
        assert_eq!(st.lock().unwrap().get("/main/st/eq/1/g"), Some(&Arg::F(0.5)));
    }

    #[test]
    fn out_of_range_values_are_refused_before_anything_is_sent() {
        let (port, st) = fake(vec![("/main/st/eq/1/g", Arg::F(0.5))], vec![]);
        let c = Conn::open_port("127.0.0.1", port).unwrap();
        let bk = std::env::temp_dir().join(format!("sfoh-console-{port}")).join("b.json");
        assert!(apply(&c, "127.0.0.1", &[m("/main/st/eq/1/g", "f", 1.5)], &bk).is_err());
        assert!(!bk.exists());
        assert_eq!(st.lock().unwrap().get("/main/st/eq/1/g"), Some(&Arg::F(0.5)));
    }

    #[test]
    fn restore_refuses_another_consoles_backup() {
        let (port, _) = fake(vec![("/main/st/eq/on", Arg::I(0))], vec![]);
        let c = Conn::open_port("127.0.0.1", port).unwrap();
        let bk = std::env::temp_dir().join(format!("sfoh-console-{port}")).join("b.json");
        std::fs::create_dir_all(bk.parent().unwrap()).unwrap();
        std::fs::write(&bk, r#"{"ip":"10.0.0.9","saved":0,"values":[]}"#).unwrap();
        assert!(restore(&c, "127.0.0.1", &bk).is_err());
    }
}
